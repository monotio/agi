import { numberedLabel } from "../../../src/logic/numberedLabels.ts";
/**
 * The world map's view model: merges the durable room journal (observed
 * facts), the authoring world's planned exits (intent) and the static scan
 * of the booted resources (candidates) into one labelled graph. The merge
 * itself is pure (src/agent/roomMap.ts); this composable owns the session
 * bookkeeping, the bounded thumbnail cache, deterministic layout and the
 * sidecar's storage lifecycle.
 *
 * Identity rules: a journal entry belongs to the boot session it arrived in
 * and to the resource revision in play (boot revision + patch generation).
 * A thumbnail binds only to a frame whose (patchGeneration, cycle) matches a
 * current-session entry — never "the next frame", so a stale or replayed
 * frame cannot repaint a room. Static picture renders appear only where a
 * literal picture use was scanned, and are labelled static.
 */
import { computed, reactive, ref, watch, type ComputedRef, type Ref } from "vue";
import {
  mergeRoomGraph,
  type MapExperience,
  type RoomGraph,
  type RoomMapSidecar,
  type RoomObservation,
  type StaticRoomScan,
} from "../../../src/agent/roomGraph.ts";
import type { RoomAnalysisStarter } from "./roomAnalysisRunner.ts";
import {
  createWorldDraft,
  draftAddExit,
  draftEdit,
  draftRemoveExit,
  draftRemoveRoom,
  draftRenameRoom,
  draftSetBrief,
  lowestFreeRoom,
  worldRevision,
  type WorldDraft,
  type WorldPlan,
} from "../../../src/agent/worldPlan.ts";
import { parseGameTests } from "../../../src/agent/gameTestFormat.ts";
import { openContainer } from "../../../src/container/container.ts";
import { renderPicture } from "../../../src/picture/renderer.ts";
import { createPictureSurface } from "../../../src/types.ts";
import { detectProfile, type AgiProfile } from "../../../src/runtime/profile.ts";
import {
  getOrExtractCheckpoints,
  loadWalkthrough,
  resolveWalkthrough,
} from "../walkthrough/walkthrough.ts";
import type { AgentSession } from "../agent/agentSession.ts";
import type { AuthoringState } from "../../../src/agent/authoringState.ts";
import type { BootedGame, Frame } from "../project/gameTypes.ts";
import { resolveProgressTarget } from "../project/progressBinding.ts";
import type { ProgressTarget } from "../project/progressTarget.ts";
import type { EngineState, TextHook } from "../engine/useEngineTypes.ts";
import {
  emptyMapSidecar,
  mapArchiveData,
  mapKey,
  mergeMapSidecar,
  readMapSidecar,
  writeMapSidecar,
} from "./roomMapStore.ts";

import type { RoomTransitionNotice } from "../worker/workerProtocol.ts";

/** Durable journal cap — the sidecar contract bounds at the same number. The
 * detailed journal keeps the newest entries; visited rooms and traversable
 * edges also roll into the bounded discovery aggregate, so eviction loses
 * detail, never discovery. */
const MAX_JOURNAL = 4096;
// The discovery domain is finite: 256 source rooms × 256 targets × 5 label
// variants (four screen edges + none). The aggregate retains every distinct
// traversable edge a game can express — the bound exists for corrupt input,
// not as a policy that silently drops real observations.
const MAX_DISCOVERED_EDGES = 256 * 256 * 5;
/** Observed-frame thumbnails; evicted oldest-first. */
const MAX_THUMBS = 96;
/** Static picture renders; evicted oldest-first. Sized so a full game of
 * picture-bearing rooms stays cached — nodes render one image each. */
const MAX_STATIC_THUMBS = 256;
/** Rooms the journal still expects a landing frame for. */
const MAX_PENDING_THUMBS = 64;

const CELL_W = 220;
const CELL_H = 190;

/**
 * One displayed plan field: `draft` is the user's text, `base` the plan value
 * the draft last agreed with — the per-field compare-and-set expectation.
 * When the plan moved under a dirty draft, `conflict` holds the plan's
 * current text; the draft stays untouched for explicit reconciliation.
 */
interface PlanFieldEdit {
  draft: string;
  base: string;
  conflict: string | null;
}

/** The detail pane's edit session for one room's plan entry. */
export interface PlanRoomEdit {
  room: number;
  title: PlanFieldEdit;
  brief: PlanFieldEdit;
}

export interface MapThumbnail {
  readonly pixels: Uint8Array;
  /** "observed" is a live composed frame; "static" is a picture render. */
  readonly kind: "observed" | "static";
}

export interface ScannedResources {
  readonly key: string;
  readonly scans: Map<number, StaticRoomScan>;
  readonly shared: Set<number>;
  readonly logic: Set<number>;
  readonly picture: Set<number>;
  readonly files: Record<string, Uint8Array>;
  /** The interpreter the game boots under; null without a booted game. */
  readonly profile: AgiProfile | null;
  /** Rooms stored game tests name — a definition reference, not a pass. */
  readonly testCoverage: { referenced: Set<number>; tests: number };
}

/**
 * The stored-test facts a TESTS.JSON actually supports: `room`, `until.room`
 * and `expect.room` name rooms a test *intends* to exercise. No run result is
 * stored, so a definition is a reference, never a pass — and consecutive room
 * names do not prove a direct transition, so no edge coverage is claimed.
 */
function storedTestCoverage(
  files: Record<string, Uint8Array>,
  profile: AgiProfile | undefined,
): { referenced: Set<number>; tests: number } {
  const referenced = new Set<number>();
  let doc;
  try {
    doc = parseGameTests(files["TESTS.JSON"], profile);
  } catch {
    return { referenced, tests: 0 };
  }
  for (const test of doc.tests) {
    referenced.add(test.room);
    for (const step of test.steps) {
      const until = step["until"];
      if (until && typeof until === "object" && !Array.isArray(until)) {
        const room = (until as Record<string, unknown>)["room"];
        if (typeof room === "number") referenced.add(room);
      }
    }
    const expectRoom = test.expect?.["room"];
    if (typeof expectRoom === "number") referenced.add(expectRoom);
  }
  return { referenced, tests: doc.tests.length };
}

export interface RoomMapDeps {
  readonly startAnalysis?: RoomAnalysisStarter;
  readonly state: EngineState;
  readonly hook: TextHook;
  readonly getBootedGame: () => BootedGame | null;
  readonly getSession: () => AgentSession | null;
  readonly pauseEngine: (owner: string) => void;
  readonly resumeEngine: (owner: string) => void;
  /** The map pauses the walkthrough driver as well as the cycle timer. */
  readonly pauseWalkthrough: () => void;
  readonly resumeWalkthrough: () => void;
  /** Injectable for tests; defaults to browser storage. */
  readonly storage?: Pick<Storage, "getItem" | "setItem"> | undefined;
  /** A map edit committed to the live session world — the owner persists it
   *  and reports whether the write became durable (void counts as written). */
  readonly onWorldEdited?: (() => boolean | void | Promise<boolean | void>) | undefined;
  /** "Build this room": author one planned room against the named inbound edge. */
  readonly buildRoomFromMap?:
    ((room: number, from: number, notes: string[], exitName?: string) => Promise<void>) | undefined;
}

export interface RoomMap {
  readonly analysisStatus: Ref<"idle" | "pending" | "literal" | "resolved" | "failed">;
  readonly open: Ref<boolean>;
  readonly selected: Ref<number | undefined>;
  /**
   * Whether the World panel's selection follows the player's room. Selecting
   * the room the player is in turns it on, any other pick (or none) turns it
   * off; each entry to Create turns it back on (useCreateMode.ts).
   */
  readonly followsPlayer: Ref<boolean>;
  readonly journal: RoomObservation[];
  readonly graph: ComputedRef<RoomGraph>;
  /**
   * Which experience the map is drawn for. "play"
   * shows only discovered places and observed crossings; "create" adds plan
   * intent and technical status. The opening caller chooses; play surfaces
   * never get the plan.
   */
  readonly experience: Ref<MapExperience>;
  readonly currentRoom: ComputedRef<number | null>;
  readonly unsaved: Ref<boolean>;
  /** Load-failure explanation; the map opens empty rather than blocking play. */
  readonly storageError: Ref<string>;
  /** Bumped whenever any thumbnail changes; lets views subscribe once. */
  readonly thumbVersion: Ref<number>;
  /** Bumped whenever a node position changes (drag, nudge, reset). */
  readonly layoutVersion: Ref<number>;
  openMap(options?: { experience?: MapExperience }): void;
  closeMap(): void;
  /** Another page opens the game: store the map, and read it again when the game is back here. */
  handOver(): void;
  select(room: number | undefined): void;
  positionFor(room: number): { x: number; y: number };
  /** Move during a drag: in-memory only; moveNode commits. */
  previewNode(room: number, x: number, y: number): void;
  moveNode(room: number, x: number, y: number): void;
  resetLayout(): void;
  noteFor(room: number): string;
  setNote(room: number, note: string): void;
  edgeNoteFor(from: number, to: number, label?: string): string;
  setEdgeNote(from: number, to: number, label: string | undefined, note: string): void;
  /** Player intent for a room — its note plus the notes on its edges. */
  noteIntentFor(room: number): string[];
  thumbnailFor(room: number): MapThumbnail | null;
  /** The static scan of the booted resources (files, logic scans, pictures, stored tests). */
  readonly resources: ComputedRef<ScannedResources>;
  projectImageAdmitted(generation: number): void;
  observeFrame(frame: Frame): void;
  exportSidecar(): RoomMapSidecar;
  retrySave(): void;
  /** For a non-running game's export: the stored sidecar, or empty. */
  storedSidecar(target: string): RoomMapSidecar;
  // ---- the map as the plan surface ----------------------------------------
  /** The last plan edit's refusal, or "". */
  readonly planError: Ref<string>;
  /** The session world's revision is newer than the last durable write. */
  readonly planDirty: ComputedRef<boolean>;
  /** Why the last plan write failed, or "". */
  readonly planSaveError: Ref<string>;
  /** Persist the in-memory plan again after a refused write. */
  retryPlanSave(): Promise<void>;
  /** Room a map-triggered build is authoring, if any. */
  readonly buildingRoom: Ref<number | undefined>;
  /** That build waits for the player: its card says why, over the map or the workspace. */
  readonly buildWaits: ComputedRef<boolean>;
  setBuilding(room: number | undefined): void;
  /** Author one planned room's resources just-in-time from the map. */
  buildPlannedRoom(room: number): Promise<void>;
  /** The session carries an editable world plan, whatever the map's experience. */
  readonly planAvailable: ComputedRef<boolean>;
  /** The live session's world plan exists to edit — and this is a creator map. */
  readonly canPlan: ComputedRef<boolean>;
  /** The plan entry for a room in the session world, or null. */
  plannedEntry(room: number): WorldPlan["rooms"][string] | null;
  /** Open a field-edit session for a room's plan entry — null when not planned. */
  beginPlanEdit(room: number): PlanRoomEdit | null;
  /** Follow a plan update under an open session: clean fields refresh, dirty ones flag. */
  syncPlanEdit(edit: PlanRoomEdit): void;
  /**
   * Commit a displayed field with per-field compare-and-set. Returns null on
   * commit, "conflict" when the plan moved under a dirty draft (the field's
   * `conflict` then holds the plan's text), or a refusal message.
   */
  commitPlanField(edit: PlanRoomEdit | null, field: "title" | "brief"): string | null;
  /** Reconcile a flagged field — keep the user's text or take the plan's. */
  resolvePlanField(
    edit: PlanRoomEdit | null,
    field: "title" | "brief",
    keep: "mine" | "plan",
  ): string | null;
  renamePlannedRoom(room: number, title: string): string | null;
  setPlannedBrief(room: number, brief: string): string | null;
  addPlannedRoom(
    fromRoom: number | null,
    title: string,
    brief: string,
    exitName: string,
  ): { room?: number; error?: string };
  removePlannedRoom(room: number): string | null;
  addPlannedExit(from: number, name: string, to: number): string | null;
  removePlannedExit(from: number, name: string): string | null;
}

export function useRoomMap(deps: RoomMapDeps): RoomMap {
  const { state, hook } = deps;
  const storage = deps.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);

  const open = ref(false);
  const selected = ref<number>();
  const followsPlayer = ref(true);
  // The safe default: a caller that names no experience gets the discovered
  // view — creator intent is always an explicit ask.
  const experience = ref<MapExperience>("play");
  const unsaved = ref(false);
  const storageError = ref("");
  const thumbVersion = ref(0);
  const layoutVersion = ref(0);
  const planError = ref("");
  const buildingRoom = ref<number>();
  const buildWaits = computed(
    () =>
      buildingRoom.value !== undefined &&
      (state.agentTask?.status === "paused" || !!state.roomGeneration?.error),
  );
  /** Bumped when a map edit changes the plan — the graph re-merges intent. */
  const planVersion = ref(0);
  /**
   * Plan-save ordering: each persist takes a ticket; only the newest write's
   * outcome updates the flag, so a late ack for an older write can never
   * label newer content saved — or hide a newer failure. Successful writes
   * report their revision into state.planDurableRev (every authoring-state
   * save does); this path only fills that in when the channel did not.
   */
  let planWriteTicket = 0;
  const planSaveError = ref("");
  /**
   * The revision storage last handed this session to the map. Captured when
   * the session object first appears — before any edit — so a world whose
   * durable rev is unreported still starts clean instead of seeding itself.
   */
  let planBaselineSession: AgentSession | null = null;
  let planBaselineRev = "";

  function planRevisionNow(): string | null {
    const session = deps.getSession();
    const rooms = session?.state.authoring.world;
    if (!rooms) {
      planBaselineSession = null;
      planBaselineRev = "";
      return null;
    }
    if (session !== planBaselineSession) {
      planBaselineSession = session;
      planBaselineRev = worldRevision(rooms);
    }
    return worldRevision(rooms);
  }

  // The baseline is captured eagerly — session attach bumps worldTick — so a
  // first call arriving mid-edit never seeds the baseline to edited content.
  watch(
    () => state.worldTick,
    () => {
      void planRevisionNow();
    },
    { immediate: true },
  );

  /**
   * The edited-vs-durable comparison: the durable channel wins while it has
   * a report; before the first one, the session's opening revision stands
   * in — it is what storage handed us.
   */
  const planDirty = computed<boolean>(() => {
    void planVersion.value;
    void state.worldTick;
    void state.planDurableRev;
    const rev = planRevisionNow();
    if (rev === null) return false;
    const durable = state.planDurableRev || planBaselineRev;
    return rev !== durable;
  });

  /** Persist the plan the map just edited; durable only tracks acked writes. */
  async function persistPlan(): Promise<void> {
    const rev = planRevisionNow();
    const durableAtIssue = state.planDurableRev;
    const ticket = ++planWriteTicket;
    let ok: boolean;
    try {
      ok = (await deps.onWorldEdited?.()) ?? true;
    } catch (error) {
      // A newer save elsewhere: retrying cannot help, reloading the game can.
      if (ticket === planWriteTicket)
        planSaveError.value = error instanceof Error ? error.message : String(error);
      return;
    }
    if (ticket !== planWriteTicket) return; // a newer write owns the verdict
    if (!ok) {
      planSaveError.value =
        "The plan could not be saved. Edits are kept in memory; Retry writes them again.";
      return;
    }
    planSaveError.value = "";
    // persistSessionState reports this write itself; fill in only when the
    // channel stayed silent and no newer durable report landed mid-flight.
    if (rev !== null && state.planDurableRev === durableAtIssue) state.planDurableRev = rev;
  }

  async function retryPlanSave(): Promise<void> {
    await persistPlan();
  }
  /** The live session carries an editable world plan (authored games only). */
  const planAvailable = computed(() => plannedRooms() !== undefined);
  const canPlan = computed(() => experience.value === "create" && planAvailable.value);

  /** The durable journal — survives reboots and reloads of the same game. */
  const journal = reactive<RoomObservation[]>([]);
  /**
   * Bounded aggregate of every room ever visited and every traversable edge
   * ever crossed. Unlike the capped journal this is lossless: eviction removes
   * detail (cycles, deltas) but never the fact that a room was visited.
   */
  const discovered = {
    rooms: new Map<number, number>(),
    edges: new Map<string, { from: number; to: number; label?: string; count: number }>(),
  };
  const layout = reactive<Record<string, { x: number; y: number }>>({});
  const notes = reactive<Record<string, string>>({});
  const edgeNotes = reactive<Record<string, string>>({});

  /** The storage target the loaded map belongs to; "" while nothing is loaded. */
  let loadedKey = "";
  /** The game the map was loaded for: once its project is removed, nothing is stored. */
  let loadedGame: BootedGame | null = null;
  /** Boot counter: persisted entries' max session + 1 each time the game boots. */
  let session = 0;
  /** The booted resource revision this session's entries bind to. */
  let revision = "";
  /** Paused by the map only if the walkthrough driver was playing when it opened. */
  let walkthroughPauseOwned = false;
  /** Walkthrough coverage loaded for this storage target ("" = not loaded). */
  let coverageKey = "";
  const walkthroughCoverage = ref<{
    playtested: Set<number>;
  }>();

  /** Observed thumbnails by room; insertion order is the eviction order. */
  const thumbs = new Map<number, MapThumbnail>();
  /** Pending thumbnail binds: "patchGeneration:cycle" → room (last wins). */
  const pendingThumbs = new Map<string, number>();
  let admittedThumb: { room: number; generation: number } | undefined;
  /** Rendered picture thumbs by room; cleared when the scan revision moves. */
  const staticThumbs = new Map<number, MapThumbnail>();
  /** What rooms showed before an update, for as long as their new picture is being found. */
  const oldThumbs = new Map<number, MapThumbnail>();
  function retireThumbs(...from: Map<number, MapThumbnail>[]): void {
    for (const thumbs of from) {
      for (const [room, thumb] of thumbs) oldThumbs.set(room, thumb);
      thumbs.clear();
    }
  }
  /** Auto-assigned positions (in-memory only; manual moves persist). */
  const autoPositions = new Map<number, { x: number; y: number }>();
  let isolatedCursor = 0;
  let scanned: ScannedResources | null = null;
  let scannedGame: BootedGame | null = null;
  const analysisVersion = ref(0);
  const analysisStatus = ref<"idle" | "pending" | "literal" | "resolved" | "failed">("idle");
  let cancelAnalysis: (() => void) | undefined;
  let analysisOwner: ScannedResources | null = null;
  function cancelScan(): void {
    cancelAnalysis?.();
    cancelAnalysis = undefined;
    analysisOwner = null;
    analysisStatus.value = "idle";
  }
  const startAnalysis: RoomAnalysisStarter = (input, answer) => {
    if (deps.startAnalysis) return deps.startAnalysis(input, answer);
    let cancelled = false;
    let terminate: (() => void) | undefined;
    void import("./roomAnalysisRunner.ts")
      .then(({ startRoomAnalysis }) => {
        if (!cancelled) terminate = startRoomAnalysis(input, answer);
      })
      .catch(() => {
        if (!cancelled) answer({ phase: "failed", error: "Room paths could not be read." });
      });
    return () => {
      cancelled = true;
      terminate?.();
    };
  };
  function analyze(scan: ScannedResources, logics: ReadonlyMap<number, Uint8Array>): void {
    if (analysisOwner === scan) return;
    cancelScan();
    analysisOwner = scan;
    analysisStatus.value = "pending";
    cancelAnalysis = startAnalysis(
      { logics, ...(scan.profile ? { profile: scan.profile } : {}) },
      (answer) => {
        const game = deps.getBootedGame();
        const key = game ? `${game.revision}:${game.authoredGame?.library?.profile ?? ""}` : "";
        if (
          analysisOwner !== scan ||
          scanned !== scan ||
          game !== scannedGame ||
          key !== scan.key ||
          game?.files !== scan.files
        )
          return;
        analysisStatus.value = answer.phase;
        if (answer.phase === "failed") return prepareStaticThumbs();
        scanned = { ...scan, scans: answer.scans, shared: answer.shared };
        // Keep the same owner across both staged answers.
        scan = scanned;
        analysisOwner = scan;
        analysisVersion.value++;
      },
    );
  }

  /** The scanned game's LOGICs, or null when its container cannot be read. */
  let logicPayloadsForScan: ReadonlyMap<number, Uint8Array> | null = null;

  /** The merged static scan of the booted resources — once per revision. */
  function scanResources(request = open.value || experience.value === "create"): ScannedResources {
    void analysisVersion.value;
    const game = deps.getBootedGame();
    if (!game)
      return {
        key: "",
        scans: new Map(),
        shared: new Set(),
        logic: new Set(),
        picture: new Set(),
        files: {},
        profile: null,
        testCoverage: { referenced: new Set(), tests: 0 },
      };
    // The player's interpreter override, if any, is part of what was scanned.
    const override = game.authoredGame?.library?.profile;
    const key = `${game.revision}:${override ?? ""}`;
    if (scanned && scannedGame === game && scanned.key === key && scanned.files === game.files) {
      if (request && logicPayloadsForScan && analysisOwner !== scanned)
        analyze(scanned, logicPayloadsForScan);
      return scanned;
    }
    cancelScan();
    scannedGame = game;
    const logicPayloads = new Map<number, Uint8Array>();
    const picture = new Set<number>();
    const profile = detectProfile(new Map(Object.entries(game.files)), override);
    try {
      const container = openContainer(new Map(Object.entries(game.files)), { profile });
      // Released games list records in volumes they never shipped: each costs only itself.
      const read = (kind: "logic" | "picture", num: number): Uint8Array | null => {
        try {
          return container.getResource(kind, num);
        } catch {
          return null;
        }
      };
      for (let num = 0; num < 256; num++) {
        const payload = read("logic", num);
        if (payload) logicPayloads.set(num, payload);
        if (read("picture", num)) picture.add(num);
      }
    } catch {
      // A container that cannot enumerate degrades to journal+plan only.
      scanned = {
        key,
        scans: new Map(),
        shared: new Set(),
        logic: new Set(),
        picture,
        files: game.files,
        profile,
        testCoverage: storedTestCoverage(game.files, profile),
      };
      logicPayloadsForScan = null;
      analysisOwner = scanned;
      analysisStatus.value = "failed";
      return scanned;
    }
    logicPayloadsForScan = logicPayloads;
    scanned = {
      key,
      scans: new Map(),
      shared: new Set([0]),
      logic: new Set(logicPayloads.keys()),
      picture,
      files: game.files,
      profile,
      testCoverage: storedTestCoverage(game.files, profile),
    };
    retireThumbs(staticThumbs);
    if (request) analyze(scanned, logicPayloads);
    return scanned;
  }

  /**
   * world.rooms intent the graph shows: the live authoring session's world —
   * absent for imports, which have no plan to show.
   */
  function plannedRooms(): AuthoringState["world"]["rooms"] | undefined {
    void planVersion.value;
    // Agent-side commits (turn adoptions, session installs) signal through
    // worldTick — a plan-only change produces no patchTick.
    void state.worldTick;
    const snapshot = deps.getSession()?.getAuthoringState() as
      { authoring?: AuthoringState } | undefined;
    return snapshot?.authoring?.world?.rooms;
  }

  /** Convert a worker notice into a durable journal entry. */
  function toObservation(notice: RoomTransitionNotice): RoomObservation {
    // The booted revision moves with every patch; stamp the entry with the
    // revision in play now, not the one captured when the game loaded.
    const current = deps.getBootedGame()?.revision ?? revision;
    return {
      seq: notice.seq,
      session,
      from: notice.from,
      to: notice.to,
      cause: notice.cause,
      ...(notice.edge !== undefined ? { edge: notice.edge } : {}),
      cycle: notice.cycle,
      resourceSet: `${current}@${notice.patchGeneration}`,
      scoreDelta: notice.scoreDelta,
      gained: notice.gained,
      lost: notice.lost,
      ...(notice.history !== undefined ? { history: notice.history } : {}),
    };
  }

  /** Roll an observation into the discovery aggregate — the lossless record. */
  function noteDiscovery(entry: RoomObservation): void {
    discovered.rooms.set(entry.to, (discovered.rooms.get(entry.to) ?? 0) + 1);
    if (entry.from === null || (entry.cause !== "edge" && entry.cause !== "logic")) return;
    const key = `${entry.from}->${entry.to}:${entry.edge ?? ""}`;
    const existing = discovered.edges.get(key);
    if (existing) existing.count++;
    else if (discovered.edges.size < MAX_DISCOVERED_EDGES)
      discovered.edges.set(key, {
        from: entry.from,
        to: entry.to,
        ...(entry.edge !== undefined ? { label: entry.edge } : {}),
        count: 1,
      });
  }

  /** Drain the link's raw notices into the durable journal. */
  function drainJournal(): void {
    const pending = state.roomJournal;
    if (pending.length === 0) return;
    const notices = pending.splice(0, pending.length);
    for (const notice of notices) {
      const entry = toObservation(notice);
      journal.push(entry);
      if (journal.length > MAX_JOURNAL) journal.splice(0, journal.length - MAX_JOURNAL);
      noteDiscovery(entry);
      // Expect a landing frame at this identity; last same-cycle entry wins
      // because the frame shows the final room of that cycle.
      pendingThumbs.set(`${notice.patchGeneration}:${notice.cycle}`, notice.to);
      if (pendingThumbs.size > MAX_PENDING_THUMBS)
        pendingThumbs.delete(pendingThumbs.keys().next().value!);
    }
    persist();
  }

  /** Capture detached map data for storage and project downloads. */
  function exportSidecar(): RoomMapSidecar {
    return {
      journal: journal.map((entry) => ({
        ...entry,
        gained: [...entry.gained],
        lost: [...entry.lost],
        ...(entry.history ? { history: { ...entry.history } } : {}),
      })),
      discovered: {
        rooms: Object.fromEntries(discovered.rooms),
        edges: [...discovered.edges.values()].map((edge) => ({ ...edge })),
      },
      layout: Object.fromEntries(
        Object.entries(layout).map(([room, position]) => [room, { ...position }]),
      ),
      notes: { ...notes },
      edgeNotes: { ...edgeNotes },
    };
  }

  /**
   * A refused map write retries quietly in the background a bounded number
   * of times — the unsaved note is a status, not a player task (R10).
   */
  let unsavedRetries = 0;
  let unsavedTimer: ReturnType<typeof setTimeout> | undefined;
  /** The map snapshot this tab last read or wrote for `loadedKey`. */
  let baseSidecar: RoomMapSidecar = emptyMapSidecar();
  /** Serialized `baseSidecar` so unchanged maps write nothing. */
  let baseRaw = mapArchiveData(baseSidecar);
  /** Exact text at `mapKey(loadedKey)` when this tab last read or wrote (`undefined` on read failure). */
  let storedRaw: string | null | undefined = null;

  function clearUnsavedTimer(): void {
    if (unsavedTimer !== undefined) {
      clearTimeout(unsavedTimer);
      unsavedTimer = undefined;
    }
  }

  /**
   * The physical map target a booted game resolves to: an installed instance
   * binds its exact folder's digest, a saved project its captured body epoch.
   * Null names no durable record — an unbound game has no write authority.
   */
  function mapTarget(game: BootedGame | null): ProgressTarget | null {
    return game ? resolveProgressTarget(game) : null;
  }

  function applySidecar(sidecar: RoomMapSidecar, syncLayout = false): void {
    journal.splice(
      0,
      journal.length,
      ...sidecar.journal.map((entry) => ({
        ...entry,
        gained: [...entry.gained],
        lost: [...entry.lost],
        ...(entry.history ? { history: { ...entry.history } } : {}),
      })),
    );
    discovered.rooms.clear();
    for (const [num, count] of Object.entries(sidecar.discovered.rooms))
      discovered.rooms.set(Number(num), count);
    discovered.edges.clear();
    for (const e of sidecar.discovered.edges)
      discovered.edges.set(`${e.from}->${e.to}:${e.label ?? ""}`, {
        from: e.from,
        to: e.to,
        ...(e.label !== undefined ? { label: e.label } : {}),
        count: e.count,
      });
    for (const k of Object.keys(layout)) if (!Object.hasOwn(sidecar.layout, k)) delete layout[k];
    for (const [k, pos] of Object.entries(sidecar.layout)) {
      layout[k] = { ...pos };
      autoPositions.delete(Number(k));
    }
    for (const k of Object.keys(notes)) if (!Object.hasOwn(sidecar.notes, k)) delete notes[k];
    Object.assign(notes, sidecar.notes);
    for (const k of Object.keys(edgeNotes))
      if (!Object.hasOwn(sidecar.edgeNotes, k)) delete edgeNotes[k];
    Object.assign(edgeNotes, sidecar.edgeNotes);
    if (syncLayout) layoutVersion.value++;
  }

  function adoptSaved(
    sidecar: RoomMapSidecar,
    serialized: string,
    rawInStorage: string | null,
    merged: boolean,
  ): void {
    if (merged) {
      applySidecar(sidecar, true);
      const maxSession = sidecar.journal.reduce((max, e) => Math.max(max, e.session), 0);
      if (maxSession >= session) session = maxSession + 1;
    }
    baseSidecar = sidecar;
    baseRaw = serialized;
    storedRaw = rawInStorage;
    unsaved.value = false;
    unsavedRetries = 0;
    clearUnsavedTimer();
  }

  /**
   * Store local map changes without replacing a record another tab wrote since
   * this tab last read or wrote it. Unchanged maps write nothing; when storage
   * moved, local deltas merge on top of the newer record.
   */
  function saveSidecar(): boolean {
    if (!loadedKey || !storage || loadedGame?.removed) return true;
    const local = exportSidecar();
    const localRaw = mapArchiveData(local);
    if (localRaw === baseRaw) {
      unsaved.value = false;
      unsavedRetries = 0;
      clearUnsavedTimer();
      return true;
    }
    let currentRaw: string | null;
    try {
      currentRaw = storage.getItem(mapKey(loadedKey));
    } catch {
      return false;
    }
    if (currentRaw !== storedRaw) {
      let remote: RoomMapSidecar;
      try {
        remote = readMapSidecar(storage, loadedKey);
      } catch {
        return false;
      }
      const merged = mergeMapSidecar(baseSidecar, local, remote);
      const nextRaw = mapArchiveData(merged);
      if (nextRaw === mapArchiveData(remote)) {
        adoptSaved(merged, nextRaw, currentRaw, true);
        return true;
      }
      if (!writeMapSidecar(storage, loadedKey, merged)) return false;
      adoptSaved(merged, nextRaw, nextRaw, true);
      return true;
    }
    if (!writeMapSidecar(storage, loadedKey, local)) return false;
    adoptSaved(local, localRaw, localRaw, false);
    return true;
  }

  function persist(): void {
    // A removed or unbound project stores nothing; its map lives on in memory only.
    if (!loadedKey || !storage || loadedGame?.removed) return;
    // A queued write lands only while the slot's live game still resolves to
    // the target this map was loaded for — after a swap the handoff flush owns
    // the old address and nothing follows the incoming game under it.
    if (mapTarget(deps.getBootedGame())?.locator !== loadedKey) return;
    if (saveSidecar()) return;
    unsaved.value = true;
    scheduleSaveRetry();
  }

  /**
   * The handoff write: the outgoing map's last state lands under the target
   * it was loaded for even as the slot moves on — its own captured address,
   * never the incoming game's.
   */
  function flushLoaded(): void {
    if (!loadedKey || !storage || loadedGame?.removed) return;
    saveSidecar();
  }

  function retrySave(): void {
    if (!loadedKey || !storage || loadedGame?.removed) return;
    if (mapTarget(deps.getBootedGame())?.locator !== loadedKey) return;
    saveSidecar();
  }

  function scheduleSaveRetry(): void {
    if (unsavedTimer !== undefined || unsavedRetries >= 3) return;
    unsavedTimer = setTimeout(() => {
      unsavedTimer = undefined;
      if (!unsaved.value) return;
      unsavedRetries++;
      retrySave();
      if (unsaved.value) scheduleSaveRetry();
    }, 4000);
  }

  function storedSidecar(target: string): RoomMapSidecar {
    // The live map answers only its exact loaded physical locator; every
    // other spelling — a released legacy key included — reads its own record.
    if (target === loadedKey) return exportSidecar();
    if (!storage) return emptyMapSidecar();
    try {
      return readMapSidecar(storage, target);
    } catch {
      return emptyMapSidecar();
    }
  }

  /** Load (or reset) the map for the game now in the slot. */
  function loadFor(game: BootedGame | null): void {
    const target = mapTarget(game);
    const key = target?.locator ?? "";
    // A bound target compares by locator; an unbound game ("") only continues
    // the map while the same game object still owns the slot — a different
    // unbound game never inherits another session's map.
    if (key === loadedKey && (key !== "" || game === loadedGame)) {
      // Same game rebooting: drain the old session's last notices, then keep
      // discovery and start a new session — a stale frame can never bind.
      drainJournal();
      persist();
      loadedGame = game;
      session = journal.reduce((max, e) => Math.max(max, e.session), 0) + 1;
      revision = game?.revision ?? "";
      pendingThumbs.clear();
      return;
    }
    drainJournal();
    if (loadedKey) flushLoaded();
    if (loadedGame !== null) planWriteTicket++;
    loadedKey = key;
    loadedGame = game;
    resetMapMemory();
    revision = game?.revision ?? "";
    if (target && storage) loadStoredSidecar(target);
    session = journal.reduce((max, e) => Math.max(max, e.session), 0) + 1;
  }

  /** Clear every per-game collection — loadFor, unload and review share it. */
  function resetMapMemory(): void {
    journal.splice(0, journal.length);
    discovered.rooms.clear();
    discovered.edges.clear();
    walkthroughCoverage.value = undefined;
    coverageKey = "";
    for (const k of Object.keys(layout)) delete layout[k];
    for (const k of Object.keys(notes)) delete notes[k];
    for (const k of Object.keys(edgeNotes)) delete edgeNotes[k];
    thumbs.clear();
    staticThumbs.clear();
    oldThumbs.clear();
    pendingThumbs.clear();
    autoPositions.clear();
    isolatedCursor = 0;
    cancelScan();
    scanned = null;
    scannedGame = null;
    logicPayloadsForScan = null;
    selected.value = undefined;
    planError.value = "";
    planSaveError.value = "";
    unsaved.value = false;
    unsavedRetries = 0;
    clearUnsavedTimer();
    baseSidecar = emptyMapSidecar();
    baseRaw = mapArchiveData(baseSidecar);
    storedRaw = null;
    storageError.value = "";
  }

  /** Read the stored sidecar into memory; a read failure is reported, not fatal. */
  function loadStoredSidecar(key: ProgressTarget): void {
    if (!storage) return;
    try {
      const currentRaw = storage.getItem(mapKey(key.locator));
      const stored = readMapSidecar(storage, key);
      applySidecar(stored);
      baseSidecar = exportSidecar();
      baseRaw = mapArchiveData(baseSidecar);
      storedRaw = currentRaw;
    } catch (error) {
      storageError.value = error instanceof Error ? error.message : String(error);
      storedRaw = undefined;
    }
  }

  function handOver(): void {
    drainJournal();
    flushLoaded();
    // Without its target the map stores nothing more, and loadFor reads the record anew.
    loadedKey = "";
    clearUnsavedTimer();
  }

  /** The game left the slot: persist, then release the in-memory map. */
  function unload(): void {
    drainJournal();
    if (loadedKey) flushLoaded();
    if (loadedGame !== null) planWriteTicket++;
    loadedKey = "";
    loadedGame = null;
    state.roomJournal.splice(0, state.roomJournal.length);
    resetMapMemory();
    session = 0;
    revision = "";
    open.value = false;
    buildingRoom.value = undefined;
    walkthroughPauseOwned = false;
  }

  watch(
    () => state.phase,
    (phase) => {
      if (phase === "running") loadFor(deps.getBootedGame());
      else if (phase === "idle" || phase === "error") unload();
    },
  );
  watch(() => state.roomJournal.length, drainJournal);
  watch(
    () => [state.patchTick, state.phase],
    () => {
      const game = deps.getBootedGame();
      if (
        scanned &&
        (!game ||
          game !== scannedGame ||
          scanned.files !== game.files ||
          scanned.key !== `${game.revision}:${game.authoredGame?.library?.profile ?? ""}`)
      )
        cancelScan();
    },
    { flush: "sync" },
  );

  /**
   * The current room is live position, not history: a replay seek or Take
   * control moves the engine without journal entries, so the durable record
   * is only the fallback once nothing is running.
   */
  const currentRoom = computed<number | null>(() => {
    void state.walkthrough.tick;
    if (state.walkthrough.active) {
      const room =
        typeof window === "undefined" ? undefined : window.__AGI_REPLAY__?.latest?.state.room;
      if (typeof room === "number") return room;
    }
    if (state.phase === "running") return hook.room;
    return journal[journal.length - 1]?.to ?? null;
  });

  const graph = computed<RoomGraph>(() => {
    // Subscribe to the journal's length, the patch tick (a patch changes both
    // the booted files and the authoring world), and the scan key.
    void journal.length;
    void state.patchTick;
    const scan = scanResources();
    const plan = plannedRooms();
    const wt = walkthroughCoverage.value;
    return mergeRoomGraph({
      journal,
      discovered: {
        rooms: Object.fromEntries(discovered.rooms),
        edges: [...discovered.edges.values()],
      },
      coverage: {
        playtested: wt?.playtested ?? new Set<number>(),
        referenced: scan.testCoverage.referenced,
      },
      ...(plan !== undefined ? { plan } : {}),
      scans: scan.scans,
      shared: scan.shared,
      resources: { logic: scan.logic, picture: scan.picture },
      experience: experience.value,
    });
  });

  // ---- deterministic layout -------------------------------------------------

  /** Occupied cell test against every assigned position. */
  function collides(x: number, y: number): boolean {
    for (const pos of Object.values(layout))
      if (Math.abs(pos.x - x) < CELL_W && Math.abs(pos.y - y) < CELL_H) return true;
    for (const pos of autoPositions.values())
      if (Math.abs(pos.x - x) < CELL_W && Math.abs(pos.y - y) < CELL_H) return true;
    return false;
  }

  /** First free cell on the spiral around (cx, cy); deterministic ring order. */
  function freeCell(cx: number, cy: number): { x: number; y: number } {
    for (let ring = 0; ring < 32; ring++) {
      for (let dx = -ring; dx <= ring; dx++)
        for (let dy = -ring; dy <= ring; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue;
          const x = cx + dx * CELL_W;
          const y = cy + dy * CELL_H;
          if (!collides(x, y)) return { x, y };
        }
    }
    return { x: cx + 32 * CELL_W, y: cy };
  }

  /** Direction of travel an edge label encodes. Observed edges carry the
   * source room's exit edge ("right" = the target lies off its right edge);
   * planned edges carry authored exit names ("east" = the target lies east).
   * Screen space grows downward, so top/north/up is negative y. */
  const EDGE_VECTORS: Record<string, { dx: number; dy: number }> = {
    top: { dx: 0, dy: -1 },
    north: { dx: 0, dy: -1 },
    up: { dx: 0, dy: -1 },
    bottom: { dx: 0, dy: 1 },
    south: { dx: 0, dy: 1 },
    down: { dx: 0, dy: 1 },
    left: { dx: -1, dy: 0 },
    west: { dx: -1, dy: 0 },
    right: { dx: 1, dy: 0 },
    east: { dx: 1, dy: 0 },
  };

  function positionFor(room: number): { x: number; y: number } {
    const manual = layout[String(room)];
    if (manual) return manual;
    const auto = autoPositions.get(room);
    if (auto) return auto;
    // Anchor relative to a connected neighbour already placed. A directional
    // edge wins over an unnamed one: "walked off the left edge into room 2"
    // means room 2 belongs left of the source, not wherever the spiral lands.
    let directed: { x: number; y: number } | null = null;
    let adjacent: { x: number; y: number } | null = null;
    for (const edge of graph.value.edges) {
      const outbound = edge.from === room;
      const inbound = edge.to === room;
      if (!outbound && !inbound) continue;
      const placed =
        layout[String(outbound ? edge.to : edge.from)] ??
        autoPositions.get(outbound ? edge.to : edge.from);
      if (!placed) continue;
      if (!adjacent) adjacent = { x: placed.x + CELL_W, y: placed.y };
      const v = edge.label ? EDGE_VECTORS[edge.label] : undefined;
      if (v && !directed) {
        directed = outbound
          ? { x: placed.x - v.dx * CELL_W, y: placed.y - v.dy * CELL_H }
          : { x: placed.x + v.dx * CELL_W, y: placed.y + v.dy * CELL_H };
      }
    }
    const origin = directed ?? adjacent ?? { x: 0, y: isolatedCursor++ * CELL_H * 3 };
    const pos = freeCell(origin.x, origin.y);
    autoPositions.set(room, pos);
    return pos;
  }

  function previewNode(room: number, x: number, y: number): void {
    autoPositions.set(room, { x, y });
    layoutVersion.value++;
  }

  function moveNode(room: number, x: number, y: number): void {
    layout[String(room)] = { x, y };
    autoPositions.delete(room);
    layoutVersion.value++;
    persist();
  }

  function resetLayout(): void {
    for (const k of Object.keys(layout)) delete layout[k];
    autoPositions.clear();
    isolatedCursor = 0;
    layoutVersion.value++;
    persist();
  }

  // ---- notes -----------------------------------------------------------------

  function noteFor(room: number): string {
    return notes[String(room)] ?? "";
  }

  function setNote(room: number, note: string): void {
    const key = String(room);
    if (note) notes[key] = note.slice(0, 4000);
    else delete notes[key];
    persist();
  }

  /** Edge-note identity matches the sidecar: `from->to:label` ("" for none). */
  function edgeNoteKey(from: number, to: number, label?: string): string {
    return `${from}->${to}:${label ?? ""}`;
  }

  function edgeNoteFor(from: number, to: number, label?: string): string {
    return edgeNotes[edgeNoteKey(from, to, label)] ?? "";
  }

  function setEdgeNote(from: number, to: number, label: string | undefined, note: string): void {
    const key = edgeNoteKey(from, to, label);
    if (note) edgeNotes[key] = note.slice(0, 400);
    else delete edgeNotes[key];
    persist();
  }

  /**
   * What the player pinned on the map for a room: its own note first, then a
   * bounded list of the edge notes touching it, each labelled by direction so
   * an authoring prompt can tell entrance intent from exit intent.
   */
  function noteIntentFor(room: number): string[] {
    const out: string[] = [];
    const own = notes[String(room)];
    if (own) out.push(own.slice(0, 400));
    for (const [key, note] of Object.entries(edgeNotes)) {
      const match = /^(\d+)->(\d+):(.*)$/.exec(key);
      if (!match) continue;
      const [, a, b, label] = match;
      const via = label ? ` "${label}"` : "";
      if (Number(b) === room) out.push(`exit from room ${a}${via}: ${note.slice(0, 400)}`);
      else if (Number(a) === room) out.push(`exit to room ${b}${via}: ${note.slice(0, 400)}`);
      if (out.length >= 16) break;
    }
    return out;
  }

  // ---- thumbnails -------------------------------------------------------------

  /**
   * Bind a presented frame to the room it shows. The frame's identity
   * (patchGeneration, cycle) must match a pending current-session entry —
   * anything else is ignored, so a frame can never land on the wrong room.
   */
  function observeFrame(frame: Frame): void {
    if (frame.patchGeneration === undefined || frame.cycle === undefined) return;
    const key = `${frame.patchGeneration}:${frame.cycle}`;
    const room =
      pendingThumbs.get(key) ??
      (admittedThumb?.generation === frame.patchGeneration ? admittedThumb.room : undefined);
    if (room === undefined) return;
    pendingThumbs.delete(key);
    if (admittedThumb?.generation === frame.patchGeneration) admittedThumb = undefined;
    thumbs.delete(room);
    thumbs.set(room, {
      pixels: frame.visual.slice(),
      kind: "observed",
    });
    if (thumbs.size > MAX_THUMBS) thumbs.delete(thumbs.keys().next().value!);
    thumbVersion.value++;
  }

  /**
   * Pure read — never renders. Static renders happen in prepareStaticThumbs:
   * a render inside a read bumps thumbVersion, which invalidates the very
   * computed that asked, and a capped cache would then thrash per node on
   * every read of a pictured map.
   */
  function thumbnailFor(room: number): MapThumbnail | null {
    void thumbVersion.value;
    return thumbs.get(room) ?? staticThumbs.get(room) ?? oldThumbs.get(room) ?? null;
  }

  const resources = computed(() => {
    void state.patchTick;
    void state.phase;
    return scanResources(true);
  });

  /** Runs on each graph revision; a warm cache reduces it to a cheap scan. */
  function prepareStaticThumbs(): void {
    const drawn = renderStaticThumbs();
    // Once the rooms are read, one without a new picture has none any more.
    const done =
      oldThumbs.size > 0 &&
      (analysisStatus.value === "resolved" || analysisStatus.value === "failed");
    if (done) oldThumbs.clear();
    if (drawn || done) thumbVersion.value++;
  }

  /**
   * Render the static-picture thumbs the current graph needs and does not yet
   * have — one container and profile per pass; says whether it drew one.
   */
  function renderStaticThumbs(): boolean {
    const scan = scanResources();
    const missing: [number, number][] = [];
    for (const n of graph.value.nodes) {
      if (thumbs.has(n.room) || staticThumbs.has(n.room)) continue;
      if (scan.shared.has(n.room)) continue;
      const pic = scan.scans.get(n.room)?.pictures.find((p) => scan.picture.has(p));
      if (pic !== undefined) missing.push([n.room, pic]);
    }
    if (missing.length === 0) return false;
    const files = new Map(Object.entries(scan.files));
    const profile = scan.profile ?? detectProfile(files);
    const container = openContainer(files, { profile });
    let produced = false;
    for (const [room, pic] of missing) {
      try {
        const payload = container.getResource("picture", pic);
        if (!payload) continue;
        const surface = createPictureSurface();
        renderPicture(payload, surface, { profile });
        staticThumbs.set(room, { pixels: surface.visual.slice(), kind: "static" });
        if (staticThumbs.size > MAX_STATIC_THUMBS)
          staticThumbs.delete(staticThumbs.keys().next().value!);
        produced = true;
      } catch {
        /* an undrawable picture leaves the node faceless */
      }
    }
    return produced;
  }
  let positionedAnalysisVersion = analysisVersion.value;
  watch(graph, () => {
    // A staged analysis fills existing positions. Observed crossings can
    // still improve the automatic layout when no analysis reply arrived.
    if (positionedAnalysisVersion === analysisVersion.value) {
      autoPositions.clear();
      isolatedCursor = 0;
    }
    positionedAnalysisVersion = analysisVersion.value;
    layoutVersion.value++;
    prepareStaticThumbs();
  });

  // ---- open/close ---------------------------------------------------------------

  /**
   * The walkthrough artifact's checkpoint rooms — playtested facts for this
   * game's graph. Checkpoints are sparse waypoints: the run may have passed
   * through unrecorded rooms between them, so no direct-transition coverage
   * is claimed. Loaded once per storage target; resolved against the game's
   * own edition (hasWalkthrough filters).
   */
  async function loadCoverage(): Promise<void> {
    const game = deps.getBootedGame();
    const alias = game?.revision ? resolveWalkthrough(game.revision) : null;
    const key = `${loadedKey}:${alias ?? ""}`;
    if (!game?.installed || !alias || coverageKey === key) return;
    coverageKey = key;
    try {
      const artifact = await loadWalkthrough(alias);
      if (coverageKey !== key) return;
      const playtested = new Set<number>();
      for (const cp of getOrExtractCheckpoints(artifact)) playtested.add(cp.room);
      walkthroughCoverage.value = { playtested };
    } catch {
      /* no readable walkthrough — the map shows the rest */
    }
  }

  function openMap(options?: { experience?: MapExperience }): void {
    if (analysisStatus.value === "failed") cancelScan();
    if (open.value || state.phase !== "running") return;
    experience.value = options?.experience ?? "play";
    drainJournal();
    // The map holds a pause over the active execution mode: the live cycle
    // timer and, during a walkthrough, the replay driver that keeps it moving.
    deps.pauseEngine("map");
    walkthroughPauseOwned = state.walkthrough.status === "playing";
    if (walkthroughPauseOwned) deps.pauseWalkthrough();
    void loadCoverage();
    open.value = true;
  }

  /** First agentLog index of the in-flight map build's turn. */
  let buildFeedStart = 0;
  /** Set when a mid-build close surfaced the build through the bubble. */
  let buildBubble = false;

  function closeMap(): void {
    if (!open.value) return;
    open.value = false;
    // Release the map's hold — the pause lifts only when no other owner
    // (the remix bubble, the history transport) is still holding one. A room
    // build in flight keeps its own "mapBuild" hold, so closing the map
    // mid-build cannot resume play into a half-authored room; its progress
    // moves to the agent bubble so the work stays visible.
    deps.resumeEngine("map");
    if (walkthroughPauseOwned && state.walkthrough.status === "paused") deps.resumeWalkthrough();
    walkthroughPauseOwned = false;
    if (buildingRoom.value !== undefined && !buildWaits.value) showBubble(buildingRoom.value);
  }

  function showBubble(room: number): void {
    buildBubble = true;
    const feedStartSeq = state.agentLog[buildFeedStart]?.seq;
    state.powerUp = {
      mode: "room",
      messages: deps.getSession()?.getMessages() ?? [],
      open: true,
      needsConfig: false,
      busy: true,
      feedStart: buildFeedStart,
      ...(feedStartSeq !== undefined ? { feedStartSeq } : {}),
      reply: "",
      room,
      error: "",
    };
  }

  function select(room: number | undefined): void {
    selected.value = room;
    followsPlayer.value = room !== undefined && room === currentRoom.value;
  }

  // ---- the map as the plan surface -----------------------------------------
  //
  // The live world map is also the planning surface: edits fork the session's
  // world at its current revision and commit through the revision check — a
  // conflict refuses rather than overwriting a concurrent agent turn.

  function setBuilding(room: number | undefined): void {
    buildingRoom.value = room;
  }

  /**
   * Extend the running game from a map node: author one planned room's
   * resources through the same room turn just-in-time authoring uses, against
   * the planned inbound edge when the plan names one. The map stays open —
   * the patch lands on the paused live game.
   */
  async function buildPlannedRoom(room: number): Promise<void> {
    if (experience.value !== "create" || buildingRoom.value !== undefined || !deps.buildRoomFromMap)
      return;
    const entry = plannedEntry(room);
    if (!entry) {
      planError.value = `${numberedLabel("room", room)} is not in the plan.`;
      return;
    }
    let from: number | null = null;
    let exitName: string | undefined;
    const rooms = deps.getSession()?.state.authoring.world.rooms ?? {};
    for (const [num, candidate] of Object.entries(rooms)) {
      const named = Object.entries(candidate.exits).find(([, to]) => to === room);
      if (named) {
        from = Number(num);
        exitName = named[0];
        break;
      }
    }
    from ??= currentRoom.value ?? 1;
    buildingRoom.value = room;
    buildFeedStart = state.agentLog.length;
    planError.value = "";
    try {
      await deps.buildRoomFromMap(room, from, noteIntentFor(room), exitName);
    } catch (error) {
      planError.value = String(error);
      // The card is gone with the build, and the closed map cannot say why.
      if (!open.value && !buildBubble && buildingRoom.value === room) showBubble(room);
    } finally {
      settleBubble(room);
      buildingRoom.value = undefined;
    }
  }

  /**
   * The bubble stood in for the closed map's progress. A landed build hands control back, a failed
   * one keeps its error, and the card of one that waits takes over.
   */
  function settleBubble(room: number): void {
    if (buildBubble && state.powerUp.mode === "room" && state.powerUp.room === room) {
      state.powerUp.busy = false;
      if (planError.value) state.powerUp.error = planError.value;
      else state.powerUp.open = false;
    }
    buildBubble = false;
  }
  watch(buildWaits, (waits) => waits && settleBubble(state.powerUp.room));

  /**
   * Apply a draft mutation through the shared validator. Edits fork the
   * session world and commit only while its revision is still the draft's
   * base — a moved world is a conflict, not a silent overwrite. A rejected
   * mutation leaves the target untouched.
   */
  function editWorld(mutate: (draft: WorldDraft) => string | null): string | null {
    if (experience.value !== "create") return "Edit the plan from the map in Create.";
    const session = deps.getSession();
    if (!session) return "This game has no authoring plan to edit.";
    const draft = createWorldDraft(session.state.authoring.world);
    const error = mutate(draft);
    if (error) return error;
    const result = session.commitPlanDraft(draft);
    if (result.status === "busy")
      return "The agent is mid-turn. The map accepts edits again when it finishes.";
    if (result.status === "conflict")
      return "The plan changed while you were editing. Close and reopen the map.";
    if (result.status === "invalid") return result.error;
    planVersion.value++;
    void persistPlan();
    return null;
  }

  /** Run an edit and publish its refusal for the detail pane. */
  function planOp(run: () => string | null): string | null {
    const error = run();
    planError.value = error ?? "";
    return error;
  }

  function plannedEntry(room: number): WorldPlan["rooms"][string] | null {
    if (experience.value !== "create") return null;
    return plannedRooms()?.[String(room)] ?? null;
  }

  function renamePlannedRoom(room: number, title: string): string | null {
    return planOp(() => editWorld((draft) => draftRenameRoom(draft, room, title)));
  }

  function setPlannedBrief(room: number, brief: string): string | null {
    return planOp(() => editWorld((draft) => draftSetBrief(draft, room, brief)));
  }

  /**
   * A new planned node plus — when the source is in the plan — the named exit
   * that reaches it, as one validated edit. The number is the lowest free one
   * that no built resource, observation or plan entry already claims.
   */
  function addPlannedRoom(
    fromRoom: number | null,
    title: string,
    brief: string,
    exitName: string,
  ): { room?: number; error?: string } {
    if (!title.trim()) {
      planError.value = "A room needs a title";
      return { error: planError.value };
    }
    let created: number | undefined;
    const error = planOp(() =>
      editWorld((draft) => {
        const scan = scanResources();
        const taken = new Set<number>([...scan.logic, ...discovered.rooms.keys()]);
        for (const entry of journal) taken.add(entry.to);
        const num = lowestFreeRoom(draft.world.rooms, (n) => taken.has(n));
        if (num === undefined) return "No free room numbers remain.";
        const name = exitName.trim() || "passage";
        const editError = draftEdit(draft, (world) => {
          world.rooms[String(num)] = {
            title: title.trim(),
            description: brief.trim(),
            exits: {},
          };
          const from = fromRoom === null ? undefined : world.rooms[String(fromRoom)];
          if (from) from.exits[name] = num;
        });
        if (!editError) created = num;
        return editError;
      }),
    );
    return created !== undefined
      ? { room: created }
      : { error: error ?? "The room could not be added." };
  }

  /**
   * Drop a planned room. Built rooms and rooms the journal has visited are
   * refused: deleting either would claim a fact off the record. The draft op
   * prunes the exits that pointed at the room.
   */
  function removePlannedRoom(room: number): string | null {
    return planOp(() => {
      const scan = scanResources();
      if (scan.logic.has(room) || scan.picture.has(room))
        return `${numberedLabel("room", room)} is already built. Change it with the agent.`;
      if (
        discovered.rooms.has(room) ||
        journal.some((entry) => entry.to === room || entry.from === room)
      )
        return `${numberedLabel("room", room)} is on the record: the map keeps visited rooms.`;
      return editWorld((draft) => draftRemoveRoom(draft, room));
    });
  }

  function addPlannedExit(from: number, name: string, to: number): string | null {
    return planOp(() => editWorld((draft) => draftAddExit(draft, from, name, to)));
  }

  function removePlannedExit(from: number, name: string): string | null {
    return planOp(() => editWorld((draft) => draftRemoveExit(draft, from, name)));
  }

  // ---- displayed field edits ---------------------------------------------
  //
  // A form's base is captured when the edit session opens (room selected),
  // not when a field saves. Each commit compares the field's live plan value
  // against that base — a plan update under an open form flags a conflict
  // and keeps the user's text for an explicit keep/revert choice, never a
  // silent overwrite. Clean fields simply follow the plan. A busy turn still
  // refuses through commitPlanDraft; these bases catch the turn that
  // completed while the form stayed open.

  function planFieldValue(room: number, field: "title" | "brief"): string | null {
    const entry = plannedEntry(room);
    return entry ? (field === "title" ? entry.title : entry.description) : null;
  }

  function beginPlanEdit(room: number): PlanRoomEdit | null {
    const entry = plannedEntry(room);
    if (!entry) return null;
    return {
      room,
      title: { draft: entry.title, base: entry.title, conflict: null },
      brief: { draft: entry.description, base: entry.description, conflict: null },
    };
  }

  function syncPlanEdit(edit: PlanRoomEdit): void {
    const entry = plannedEntry(edit.room);
    if (!entry) return;
    for (const field of ["title", "brief"] as const) {
      const f = edit[field];
      const current = field === "title" ? entry.title : entry.description;
      if (current === f.base) {
        // Back at the CAS anchor — any earlier flag is stale.
        f.conflict = null;
        continue;
      }
      if (f.draft === f.base || f.draft === current) {
        // Clean — or the plan converged to the user's text: follow it.
        f.draft = current;
        f.base = current;
        f.conflict = null;
      } else {
        // Dirty under a moved plan: flag with the plan's current text and
        // keep the base anchored so the commit CAS still refuses.
        f.conflict = current;
      }
    }
  }

  /**
   * The shared write for a field: the live value must still be `expect` —
   * the base for a plain commit, the flagged value for an explicit
   * overwrite. A mismatch flags `conflict` and writes nothing.
   */
  function writePlanField(
    edit: PlanRoomEdit,
    field: "title" | "brief",
    expect: string,
  ): string | null {
    const current = planFieldValue(edit.room, field);
    if (current === null)
      return planOp(() => `${numberedLabel("room", edit.room)} was removed from the plan.`);
    if (current !== expect) {
      edit[field].conflict = current;
      return "conflict";
    }
    const error = planOp(() =>
      editWorld((draft) =>
        field === "title"
          ? draftRenameRoom(draft, edit.room, edit[field].draft)
          : draftSetBrief(draft, edit.room, edit[field].draft),
      ),
    );
    if (error === null) {
      edit[field].base = edit[field].draft;
      edit[field].conflict = null;
    }
    return error;
  }

  function commitPlanField(edit: PlanRoomEdit | null, field: "title" | "brief"): string | null {
    if (!edit) return null;
    const f = edit[field];
    const current = planFieldValue(edit.room, field);
    if (f.draft === current) {
      // Nothing to write — including the plan converging to the draft.
      if (current !== null) {
        f.base = current;
        f.conflict = null;
      }
      return null;
    }
    if (field === "title" && !f.draft.trim()) return null; // an emptied blur is not an edit
    return writePlanField(edit, field, f.base);
  }

  function resolvePlanField(
    edit: PlanRoomEdit | null,
    field: "title" | "brief",
    keep: "mine" | "plan",
  ): string | null {
    if (!edit) return null;
    const f = edit[field];
    if (f.conflict === null) return null;
    if (keep === "plan") {
      const current = planFieldValue(edit.room, field);
      f.draft = current ?? f.conflict;
      f.base = f.draft;
      f.conflict = null;
      return null;
    }
    // Explicit overwrite — still CAS against the value the user saw flagged.
    return writePlanField(edit, field, f.conflict);
  }

  return {
    analysisStatus,
    open,
    selected,
    followsPlayer,
    journal,
    graph,
    experience,
    currentRoom,
    unsaved,
    storageError,
    thumbVersion,
    layoutVersion,
    openMap,
    closeMap,
    select,
    positionFor,
    previewNode,
    moveNode,
    resetLayout,
    noteFor,
    setNote,
    edgeNoteFor,
    setEdgeNote,
    noteIntentFor,
    thumbnailFor,
    resources,
    projectImageAdmitted(generation) {
      retireThumbs(staticThumbs, thumbs);
      const room = currentRoom.value;
      admittedThumb = room === null ? undefined : { room, generation };
      thumbVersion.value++;
      prepareStaticThumbs();
    },
    observeFrame,
    exportSidecar,
    handOver,
    retrySave,
    storedSidecar,
    planError,
    planDirty,
    planSaveError,
    retryPlanSave,
    buildingRoom,
    buildWaits,
    planAvailable,
    canPlan,
    setBuilding,
    buildPlannedRoom,
    plannedEntry,
    beginPlanEdit,
    syncPlanEdit,
    commitPlanField,
    resolvePlanField,
    renamePlannedRoom,
    setPlannedBrief,
    addPlannedRoom,
    removePlannedRoom,
    addPlannedExit,
    removePlannedExit,
  };
}

export type { RoomMapSidecar };
