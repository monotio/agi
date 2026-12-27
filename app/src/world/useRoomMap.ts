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
  addExit,
  addRoom,
  enterRoom,
  removeExit,
  removeRoom,
  describeRoom,
  renameRoom,
  worldDocument,
  type WorldPlan,
} from "../../../src/agent/worldPlan.ts";
import { sameBytes } from "../../../src/authoring/projectContent.ts";
import { projectPlan } from "../../../src/authoring/world.ts";
import { pictureRoomTitle } from "../shell/projectLabelContext.ts";
import type { ProjectSnapshot } from "../../../src/authoring/projectModel.ts";
import type { ProjectSession } from "../project/projectSession.ts";
import { openContainer } from "../../../src/container/container.ts";
import { renderPicture } from "../../../src/picture/renderer.ts";
import { createPictureSurface } from "../../../src/types.ts";
import { detectProfile, type AgiProfile } from "../../../src/runtime/profile.ts";
import type { AgentSession } from "../agent/agentSession.ts";
import type { BootedGame, Frame } from "../project/gameTypes.ts";
import { resolveProjectTarget } from "../project/progressBinding.ts";
import type { ProgressTarget } from "../project/progressTarget.ts";
import type { EngineState, TextHook } from "../engine/useEngineTypes.ts";
import {
  emptyMapSidecar,
  mapArchiveData,
  mapKey,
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

/** From one room to the next, with space for the line between them. */
const CELL_W = 160;
const CELL_H = 138;
/** Rooms without exits stand in rows of this many. */
const ROW = 5;

/**
 * One displayed plan field: `draft` is the user's text, `base` the plan's text
 * that it started from. When another change took the field, `conflict` holds
 * the plan's text; the draft stays untouched for the creator to choose.
 */
interface PlanFieldEdit {
  draft: string;
  base: string;
  conflict: string | null;
  /** Texts of this field that are on their way into the plan, first to last. */
  sent: string[];
}

/** The texts of one room's plan entry, as they are typed. */
export interface PlanRoomEdit {
  room: number;
  title: PlanFieldEdit;
  brief: PlanFieldEdit;
  /** The room left the plan. Another one can get its number, and not its texts. */
  gone?: true;
}

export interface MapThumbnail {
  readonly pixels: Uint8Array;
  /** "observed" is a live composed frame; "static" is a picture render. */
  readonly kind: "observed" | "static";
  /** The PICTURE that a static one was drawn from. */
  readonly source?: Uint8Array;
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
  /** The open project. The map shows its plan and edits it. */
  readonly getProjectSession: () => ProjectSession | null;
  /**
   * "Build this room": author one planned room. `here` is the room to come from when no planned
   * exit leads there. `enter` gives a room its entry in the plan first, or says false.
   */
  readonly buildRoomFromMap?:
    ((room: number, here: number, enter?: () => Promise<boolean>) => Promise<void>) | undefined;
}

export interface RoomMap {
  readonly analysisStatus: Ref<"idle" | "pending" | "literal" | "resolved" | "failed">;
  /** Play's window over the game. In Create the map is a tab (MapTab.vue). */
  readonly open: Ref<boolean>;
  /** The room whose card shows. */
  readonly selected: Ref<number | undefined>;
  readonly journal: RoomObservation[];
  readonly graph: ComputedRef<RoomGraph>;
  /**
   * The graph as the map draws it: without room 0, which only starts the game, unless the hero
   * stands there.
   */
  readonly drawn: ComputedRef<RoomGraph>;
  /**
   * Which experience the map is drawn for. "play" shows only discovered places and observed
   * crossings; "create" adds the plan and what the LOGIC names. Play's window and the tab in
   * Create each set their own.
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
  /** Open Play's window over the paused game. */
  openMap(): void;
  closeMap(): void;
  /** The map's tab in Create came on screen, or left it. */
  showTab(shown: boolean): void;
  /** Another page opens the game: store the map, and read it again when the game is back here. */
  handOver(): void;
  /** The open game became the creator's copy: its map goes on there, and the original keeps its own. */
  followCopy(): void;
  positionFor(room: number): { x: number; y: number };
  /** Move during a drag: in-memory only; moveNode commits. */
  previewNode(room: number, x: number, y: number): void;
  moveNode(room: number, x: number, y: number): void;
  resetLayout(): void;
  noteFor(room: number): string;
  setNote(room: number, note: string): void;
  /** Add a room's note to What happens here, and empty it once it is in. */
  addNoteToRoom(room: number): Promise<boolean>;
  /** The notes on the ways out of a room. */
  exitNotes(room: number): { to: number; label: string; note: string }[];
  setExitNote(from: number, to: number, label: string, note: string): void;
  thumbnailFor(room: number): MapThumbnail | null;
  /** The static scan of the booted resources (files, logic scans, pictures). */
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
  /** Room a map-triggered build is authoring, if any. */
  readonly buildingRoom: Ref<number | undefined>;
  /** That build waits for the player: its card says why, over the map or the workspace. */
  readonly buildWaits: ComputedRef<boolean>;
  /** Author one planned room's resources just-in-time from the map. */
  buildPlannedRoom(room: number): Promise<void>;
  /** An open project's plan can be edited, on the map in Create. */
  readonly canPlan: ComputedRef<boolean>;
  /** The plan's entry for a room, or null. */
  plannedEntry(room: number): WorldPlan["rooms"][string] | null;
  /** Start to edit the texts of a room on the map. Null without a plan to edit. */
  beginPlanEdit(room: number): PlanRoomEdit | null;
  /** Follow a change of the plan: clean fields refresh, dirty ones flag. */
  syncPlanEdit(edit: PlanRoomEdit): void;
  /**
   * Put a typed field into the plan. When another change took the field meanwhile, nothing is
   * written: `conflict` then holds the plan's text, and the typed text stays.
   */
  commitPlanField(edit: PlanRoomEdit | null, field: "title" | "brief"): Promise<void>;
  /**
   * A room with a typed text that is not stored: one of its plan that was refused or that is in a
   * clash nobody settled, or a Playing note that browser storage did not take.
   */
  readonly unsavedText: ComputedRef<number | undefined>;
  /** Settle a flagged field — keep the user's text or take the plan's. */
  resolvePlanField(
    edit: PlanRoomEdit | null,
    field: "title" | "brief",
    keep: "mine" | "plan",
  ): Promise<void>;
  /** The number of the new room, once it is in the plan. */
  addPlannedRoom(
    fromRoom: number | null,
    title: string,
    brief: string,
    exitName: string,
  ): Promise<number | undefined>;
  removePlannedRoom(room: number): Promise<boolean>;
  addPlannedExit(from: number, name: string, to: number): Promise<boolean>;
  /** `to` is the room that the exit led to when the person removed it. */
  removePlannedExit(from: number, name: string, to: number): Promise<boolean>;
}

export function useRoomMap(deps: RoomMapDeps): RoomMap {
  const { state, hook } = deps;
  const storage = deps.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);

  const open = ref(false);
  const tabShown = ref(false);
  const selected = ref<number>();
  // The safe default: creator intent is always an explicit ask.
  const experience = ref<MapExperience>("play");
  const unsaved = ref(false);
  /** The room of a note that browser storage did not take. */
  const unsavedNote = ref<number>();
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
  /**
   * The open project's plan, as it is after every change, Undo and Redo. Without an open project,
   * as in Play, the Agent has the plan that names the rooms it made.
   */
  const plan = computed<WorldPlan | undefined>(() => {
    // Every change to the project counts here. Nothing changes the Agent's plan while the map is open.
    void state.patchTick;
    void state.phase;
    void open.value;
    const project = deps.getProjectSession();
    try {
      return project
        ? projectPlan(project.model.capture())
        : deps.getSession()?.state.authoring.world;
    } catch {
      return undefined; // an unreadable plan: the map shows the rest
    }
  });
  const canPlan = computed(
    () => experience.value === "create" && !!plan.value && !!deps.getProjectSession(),
  );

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
  /** Rooms that got their place before a compass exit said on which side they are. */
  const placedAnywhere = new Set<number>();
  /** What the places come from: they start anew in Play, in Create and at the first reading. */
  let placedFrom = "";
  let scanned: ScannedResources | null = null;
  /** The last finished reading of this game's LOGICs: the map keeps its ways while a change is read. */
  let read: Pick<ScannedResources, "scans" | "shared"> | null = null;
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
        if (answer.phase === "failed") {
          read = null;
          analysisVersion.value++;
          return prepareStaticThumbs();
        }
        scanned = { ...scan, scans: answer.scans, shared: answer.shared };
        if (answer.phase === "resolved" || !read) read = scanned;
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
      };
      read = null;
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
    };
    retireThumbs(staticThumbs);
    if (request) analyze(scanned, logicPayloads);
    return scanned;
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
  /** Exact text at `mapKey(loadedKey)` after this tab's last load or write. */
  let storedRaw: string | null | undefined;

  /**
   * The physical map target a booted game resolves to: an installed instance
   * binds its exact folder's digest, a saved project its captured body epoch.
   * Null names no durable record — an unbound game has no write authority.
   */
  function mapTarget(game: BootedGame | null): ProgressTarget | null {
    return game && resolveProjectTarget(game);
  }

  function writeLoaded(): boolean {
    try {
      // A map that another tab wrote since stays.
      if (storage!.getItem(mapKey(loadedKey)) !== storedRaw) return false;
    } catch {
      return false;
    }
    const sidecar = exportSidecar();
    if (!writeMapSidecar(storage!, loadedKey, sidecar)) return false;
    storedRaw = mapArchiveData(sidecar);
    unsaved.value = false;
    unsavedNote.value = undefined;
    unsavedRetries = 0;
    return true;
  }

  function persist(): void {
    // A removed or unbound project stores nothing; its map lives on in memory only.
    if (!loadedKey || !storage || loadedGame?.removed) return;
    // A queued write lands only while the slot's live game still resolves to
    // the target this map was loaded for — after a swap the handoff flush owns
    // the old address and nothing follows the incoming game under it.
    if (mapTarget(deps.getBootedGame())?.locator !== loadedKey) return;
    if (writeLoaded()) return;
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
    writeLoaded();
  }

  function retrySave(): void {
    if (!loadedKey || !storage || loadedGame?.removed) return;
    if (mapTarget(deps.getBootedGame())?.locator !== loadedKey) return;
    writeLoaded();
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
    for (const k of Object.keys(layout)) delete layout[k];
    for (const k of Object.keys(notes)) delete notes[k];
    for (const k of Object.keys(edgeNotes)) delete edgeNotes[k];
    thumbs.clear();
    staticThumbs.clear();
    oldThumbs.clear();
    pendingThumbs.clear();
    forgetPlaces();
    cancelScan();
    scanned = null;
    read = null;
    scannedGame = null;
    logicPayloadsForScan = null;
    selected.value = undefined;
    planError.value = "";
    planEdits.clear();
    unsaved.value = false;
    unsavedNote.value = undefined;
    unsavedRetries = 0;
    if (unsavedTimer !== undefined) {
      clearTimeout(unsavedTimer);
      unsavedTimer = undefined;
    }
    storedRaw = undefined;
    storageError.value = "";
  }

  /** Read the stored sidecar into memory; a read failure is reported, not fatal. */
  function loadStoredSidecar(key: ProgressTarget): void {
    if (!storage) return;
    try {
      const raw = storage.getItem(mapKey(key.locator));
      const stored = readMapSidecar(storage, key);
      journal.push(...stored.journal);
      for (const [num, count] of Object.entries(stored.discovered.rooms))
        discovered.rooms.set(Number(num), count);
      for (const e of stored.discovered.edges)
        discovered.edges.set(`${e.from}->${e.to}:${e.label ?? ""}`, {
          from: e.from,
          to: e.to,
          ...(e.label !== undefined ? { label: e.label } : {}),
          count: e.count,
        });
      Object.assign(layout, stored.layout);
      Object.assign(notes, stored.notes);
      Object.assign(edgeNotes, stored.edgeNotes);
      storedRaw = raw;
    } catch (error) {
      storageError.value = error instanceof Error ? error.message : String(error);
    }
  }

  function followCopy(): void {
    const game = deps.getBootedGame();
    const key = mapTarget(game)?.locator ?? "";
    if (!loadedKey || key === loadedKey) return;
    drainJournal();
    flushLoaded();
    loadedGame = game;
    loadedKey = key;
    storedRaw = null;
    persist();
  }

  function handOver(): void {
    drainJournal();
    flushLoaded();
    // Without its target the map stores nothing more, and loadFor reads the record anew.
    loadedKey = "";
  }

  /** The game left the slot: persist, then release the in-memory map. */
  function unload(): void {
    drainJournal();
    if (loadedKey) flushLoaded();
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
    // Subscribe to the journal's length, the patch tick and the scan key.
    void journal.length;
    void state.patchTick;
    const scan = scanResources();
    const { scans, shared } = read ?? scan;
    return mergeRoomGraph({
      journal,
      discovered: {
        rooms: Object.fromEntries(discovered.rooms),
        edges: [...discovered.edges.values()],
      },
      ...(plan.value ? { plan: plan.value.rooms } : {}),
      scans,
      shared,
      resources: { logic: scan.logic },
      experience: experience.value,
    });
  });
  const beforeTheGame = computed(() => currentRoom.value === 0);
  const drawn = computed<RoomGraph>(() => {
    const { nodes } = graph.value;
    const edges = graph.value.edges.filter(({ everywhere }) => !everywhere);
    if (beforeTheGame.value || nodes.length === 1) return { nodes, edges };
    return {
      nodes: nodes.filter(({ room }) => room !== 0),
      edges: edges.filter(({ from, to }) => from !== 0 && to !== 0),
    };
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

  // A drag shows its place before it is kept.
  const placeOf = (room: number) => autoPositions.get(room) ?? layout[String(room)];
  const sideOf = (label?: string) => (label === undefined ? undefined : EDGE_VECTORS[label]);

  function forgetPlaces(): void {
    autoPositions.clear();
    placedAnywhere.clear();
  }

  /**
   * Give every room that has no place yet one beside a neighbour. Compass exits go first: "walked
   * off the left edge into room 2" puts room 2 on the left. The order depends on the exits alone,
   * not on who knows them, so the same game gives the same map.
   */
  function placeRooms(): void {
    const { nodes, edges } = drawn.value;
    const waiting = new Set(nodes.map(({ room }) => room).filter((room) => !placeOf(room)));
    if (!waiting.size) return;
    const ways = edges
      .filter(({ from, to }) => from !== to)
      .sort(
        (a, b) =>
          Number(!sideOf(a.label)) - Number(!sideOf(b.label)) ||
          a.from - b.from ||
          a.to - b.to ||
          ((a.label ?? "") < (b.label ?? "") ? -1 : 1),
      );
    const connected = new Set(ways.flatMap(({ from, to }) => [from, to]));
    const sided = new Set(ways.flatMap(({ from, to, label }) => (sideOf(label) ? [from, to] : [])));
    /** The left end of the first row under everything that has a place. */
    const below = () => {
      const all = nodes.flatMap(({ room }) => placeOf(room) ?? []);
      return all.length
        ? {
            x: Math.min(...all.map(({ x }) => x)),
            y: Math.max(...all.map(({ y }) => y)) + CELL_H,
          }
        : { x: 0, y: 0 };
    };
    /** Without a side a room stands on the one nearest the middle, so a long walk is no long row. */
    const besideRoom = (room: { x: number; y: number }) => {
      const all = nodes.flatMap((node) => placeOf(node.room) ?? []);
      const middle = {
        x: all.reduce((sum, { x }) => sum + x, 0) / all.length,
        y: all.reduce((sum, { y }) => sum + y, 0) / all.length,
      };
      const far = ({ x, y }: { x: number; y: number }) =>
        Math.hypot((x - middle.x) / CELL_W, (y - middle.y) / CELL_H);
      const [near] = ["right", "bottom", "left", "top"]
        .map((side) => EDGE_VECTORS[side]!)
        .map(({ dx, dy }) => ({ x: room.x + dx * CELL_W, y: room.y + dy * CELL_H }))
        .filter(({ x, y }) => !collides(x, y))
        .sort((a, b) => far(a) - far(b));
      return near ?? room;
    };
    const put = (room: number, x: number, y: number) => {
      waiting.delete(room);
      autoPositions.set(room, freeCell(x, y));
      if (!sided.has(room)) placedAnywhere.add(room);
    };
    for (;;) {
      const way = ways.find(({ from, to }) => waiting.has(from) !== waiting.has(to));
      if (way) {
        const { from, to, label } = way;
        const back = waiting.has(from);
        const beside = placeOf(back ? to : from)!;
        const side = sideOf(label);
        const step = back ? -1 : 1;
        const at = side
          ? { x: beside.x + side.dx * step * CELL_W, y: beside.y + side.dy * step * CELL_H }
          : besideRoom(beside);
        put(back ? from : to, at.x, at.y);
        continue;
      }
      const next = [...waiting].find((room) => connected.has(room));
      if (next === undefined) break;
      const { x, y } = below();
      put(next, x, y);
    }
    // Rooms that no exit reaches yet stand together in rows under the rest.
    const { x, y } = below();
    [...waiting].forEach((room, i) =>
      put(room, x + (i % ROW) * CELL_W, y + Math.floor(i / ROW) * CELL_H),
    );
  }

  /**
   * A room keeps its place when the graph changes. One that was placed before any compass exit
   * named its side moves there once an exit does.
   */
  function reviewPlaces(): void {
    const from = `${experience.value}:${read ? "read" : ""}`;
    if (from !== placedFrom) forgetPlaces();
    placedFrom = from;
    const { nodes, edges } = drawn.value;
    const rooms = new Set(nodes.map(({ room }) => room));
    for (const room of autoPositions.keys())
      if (!rooms.has(room)) {
        autoPositions.delete(room);
        placedAnywhere.delete(room);
      }
    for (const { from, to, label } of edges) {
      if (from === to || !sideOf(label)) continue;
      const moves = [to, from].find((room) => placedAnywhere.has(room));
      if (moves !== undefined && placeOf(from) && placeOf(to)) autoPositions.delete(moves);
      placedAnywhere.delete(from);
      placedAnywhere.delete(to);
    }
  }

  function positionFor(room: number): { x: number; y: number } {
    if (!placeOf(room)) placeRooms();
    return placeOf(room) ?? { x: 0, y: 0 };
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
    forgetPlaces();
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
    persistNote(room);
  }

  function persistNote(room: number): void {
    persist();
    if (unsaved.value) unsavedNote.value = room;
  }

  /** The rooms whose note is on its way. A second click does not send it again. */
  const notesOnTheWay = new Set<number>();
  async function addNoteToRoom(room: number): Promise<boolean> {
    const note = noteFor(room);
    const text = note.trim();
    if (!text || notesOnTheWay.has(room)) return false;
    const project = deps.getProjectSession();
    notesOnTheWay.add(room);
    const added = await editPlan((plan, now) => {
      enter(plan, room, now);
      const before = plan.rooms[String(room)]?.description ?? "";
      // An earlier try that could not be saved has put it there already.
      if (!`\n${before}`.endsWith(`\n${text}`))
        describeRoom(plan, room, [before, text].filter(Boolean).join("\n"));
    });
    // The note stays until storage has the room's text. The project says when it could not save.
    const kept =
      added &&
      (await project!.flush().then(
        () => true,
        () => false,
      ));
    notesOnTheWay.delete(room);
    // Another game can be open by now, and what was typed meanwhile stays.
    if (kept && project === deps.getProjectSession() && noteFor(room) === note) setNote(room, "");
    return added;
  }

  /** The sidecar's key for a way: `from->to:label`, with an empty label for none. */
  function exitNotes(room: number): { to: number; label: string; note: string }[] {
    return Object.entries(edgeNotes).flatMap(([key, note]) => {
      const [, from, to, label] = /^(\d+)->(\d+):(.*)$/s.exec(key) ?? [];
      return Number(from) === room ? [{ to: Number(to), label: label ?? "", note }] : [];
    });
  }

  function setExitNote(from: number, to: number, label: string, note: string): void {
    const key = `${from}->${to}:${label}`;
    if (note) edgeNotes[key] = note.slice(0, 400);
    else delete edgeNotes[key];
    persistNote(from);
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
        // An Update changes a few PICTUREs. The others are not drawn again.
        const old = oldThumbs.get(room);
        if (old?.source && sameBytes(old.source, payload)) staticThumbs.set(room, old);
        else {
          const surface = createPictureSurface();
          renderPicture(payload, surface, { profile });
          staticThumbs.set(room, {
            pixels: surface.visual.slice(),
            kind: "static",
            source: payload.slice(),
          });
        }
        if (staticThumbs.size > MAX_STATIC_THUMBS)
          staticThumbs.delete(staticThumbs.keys().next().value!);
        produced = true;
      } catch {
        /* an undrawable picture leaves the node faceless */
      }
    }
    return produced;
  }
  watch(drawn, () => {
    reviewPlaces();
    layoutVersion.value++;
    prepareStaticThumbs();
  });

  // ---- open/close ---------------------------------------------------------------

  function openMap(): void {
    if (analysisStatus.value === "failed") cancelScan();
    if (open.value || state.phase !== "running") return;
    experience.value = "play";
    drainJournal();
    // The map holds a pause over the active execution mode: the live cycle
    // timer and, during a walkthrough, the replay driver that keeps it moving.
    deps.pauseEngine("map");
    walkthroughPauseOwned = state.walkthrough.status === "playing";
    if (walkthroughPauseOwned) deps.pauseWalkthrough();
    open.value = true;
  }

  function closeMap(): void {
    if (!open.value) return;
    open.value = false;
    // Release the map's hold — the pause lifts only when no other owner
    // (the remix bubble, the history transport) is still holding one.
    deps.resumeEngine("map");
    if (walkthroughPauseOwned && state.walkthrough.status === "paused") deps.resumeWalkthrough();
    walkthroughPauseOwned = false;
  }

  function showTab(shown: boolean): void {
    if (shown && !tabShown.value) {
      if (analysisStatus.value === "failed") {
        cancelScan();
        analysisVersion.value++;
      }
      experience.value = "create";
      planError.value = "";
    }
    tabShown.value = shown;
  }

  // What was refused for one room is no news about the next.
  watch(selected, () => (planError.value = ""), { flush: "sync" });

  // ---- the map as the plan surface -----------------------------------------
  //
  // In Create the map also edits the plan. Each edit is a function that runs on the plan as the
  // project has it when the edit's turn comes, so there is nothing to join.

  /**
   * Extend the running game from the map: author one planned room's resources through the same
   * room turn just-in-time authoring uses. The game shows its progress, and the room's card.
   */
  async function buildPlannedRoom(room: number): Promise<void> {
    if (!canPlan.value || buildingRoom.value !== undefined || !deps.buildRoomFromMap) return;
    buildingRoom.value = room;
    const feedStart = state.agentLog.length;
    try {
      planError.value = "";
      // LOGIC can lead to a room that the plan does not have.
      const enterFirst = plannedEntry(room)
        ? undefined
        : () => editPlan((plan, now) => enter(plan, room, now));
      await deps.buildRoomFromMap(room, currentRoom.value ?? 1, enterFirst);
    } catch (error) {
      // Another game can be open by now.
      if (buildingRoom.value !== room) return;
      const inGame = scanResources().logic.has(room);
      const message =
        inGame || selected.value === room
          ? messageOf(error)
          : `${numberedLabel("room", room)} was not built. ${messageOf(error)}`;
      if (tabShown.value) planError.value = message;
      // The game's own bar says that a finished room waits to be saved.
      else if (!inGame) sayInAgent(room, message, feedStart);
    } finally {
      buildingRoom.value = undefined;
    }
  }

  /** The room's card is not on screen, so the Agent says why it was not built. */
  function sayInAgent(room: number, error: string, feedStart: number): void {
    const feedStartSeq = state.agentLog[feedStart]?.seq;
    state.powerUp = {
      mode: "room",
      messages: deps.getSession()?.getMessages() ?? [],
      open: true,
      needsConfig: false,
      busy: false,
      feedStart,
      ...(feedStartSeq !== undefined ? { feedStartSeq } : {}),
      reply: "",
      room,
      error,
    };
  }

  const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

  /**
   * Run `edit` on the project's plan. What it throws changes nothing and says why beside the room;
   * a refused save is the project's own "Could not save. Retry".
   */
  async function editPlan(
    edit: (plan: WorldPlan, now: ProjectSnapshot, project: ProjectSession) => void,
  ): Promise<boolean> {
    planError.value = "";
    const project = deps.getProjectSession();
    try {
      if (!canPlan.value || !project) throw new Error("Edit the plan from the map in Create.");
      const { status } = await project.editPlan("Updated plan", (now) => {
        const plan = projectPlan(now);
        const before = JSON.stringify(plan);
        edit(plan, now, project);
        return JSON.stringify(plan) === before
          ? String(now.read("world")?.content ?? "{}")
          : worldDocument(plan);
      });
      if (status === "refused") throw new Error("This change was not saved. Try again.");
      return true;
    } catch (error) {
      // Another game can be open by now.
      if (project === deps.getProjectSession()) planError.value = messageOf(error);
      return false;
    }
  }

  function plannedEntry(room: number): WorldPlan["rooms"][string] | null {
    if (experience.value !== "create") return null;
    return plan.value?.rooms[String(room)] ?? null;
  }

  /**
   * The game has the room or leads to it, whatever the plan says. Play's map draws only the rooms
   * that the player found, so the project is asked too.
   */
  const inTheGame = (room: number) =>
    !!deps.getProjectSession()?.model.capture().read(`logic:${room}`) ||
    graph.value.nodes.some(
      (node) => node.room === room && (node.authored || node.observed || node.staticTarget),
    );

  /**
   * A room of the game that the plan does not have gets its entry with the first edit, under the
   * name that everybody reads already: the one in the first line of its PICTURE.
   */
  function enter(plan: WorldPlan, room: number, now: ProjectSnapshot): void {
    if (!inTheGame(room)) return;
    const name = scanResources()
      .scans.get(room)
      ?.pictures.map((num) => pictureRoomTitle(now.read(`picture:${num}`)?.content))
      .find(Boolean);
    enterRoom(plan, room, name);
  }

  /** A room whose parts AI is making, for the map or for the hero at its door. */
  const isBeingBuilt = (room: number) =>
    room === buildingRoom.value || room === state.roomGeneration?.room;

  /** Whether the player was in the room: the map keeps such rooms. */
  const visited = (room: number) =>
    discovered.rooms.has(room) || journal.some((entry) => entry.to === room || entry.from === room);

  /**
   * A new planned node plus — when the source is in the plan — the named exit
   * that reaches it, as one edit. The number is the lowest free one that no
   * resource, unfinished part or room of the map has at that moment.
   */
  async function addPlannedRoom(
    fromRoom: number | null,
    title: string,
    brief: string,
    exitName: string,
  ): Promise<number | undefined> {
    let created: number | undefined;
    const added = await editPlan((plan, now, project) => {
      const keys = [...now.keys, ...project.pendingDrafts().map(({ key }) => key)];
      const taken = new Set([
        ...keys.flatMap((key) => /^(?:logic|picture):(\d+)$/.exec(key)?.[1] ?? []).map(Number),
        // LOGIC can lead to a room that nobody made yet.
        ...graph.value.nodes.map((node) => node.room),
        ...[buildingRoom.value, state.roomGeneration?.room].filter((room) => room !== undefined),
      ]);
      created = addRoom(plan, { title, description: brief }, taken);
      if (fromRoom !== null) enter(plan, fromRoom, now);
      const from = fromRoom !== null && plan.rooms[String(fromRoom)];
      if (!from) return;
      let name = exitName.trim() || "passage";
      for (let n = 2; !exitName.trim() && from.exits[name] !== undefined; n++)
        name = `passage ${n}`;
      addExit(plan, fromRoom, name, created);
    });
    return added ? created : undefined;
  }

  /**
   * Drop a planned room and the exits that lead to it. Built rooms and rooms
   * the journal has visited are refused: deleting either would claim a fact
   * off the record.
   */
  function removePlannedRoom(room: number): Promise<boolean> {
    return editPlan((plan, now) => {
      if (now.read(`logic:${room}`) || now.read(`picture:${room}`))
        throw new Error(
          `${numberedLabel("room", room)} is already built. Change it with the Agent.`,
        );
      if (visited(room))
        throw new Error(
          `${numberedLabel("room", room)} is on the record: the map keeps visited rooms.`,
        );
      if (isBeingBuilt(room))
        throw new Error(
          `${numberedLabel("room", room)} is being built. Stop that first, then delete the room.`,
        );
      removeRoom(plan, room);
    });
  }

  function addPlannedExit(from: number, name: string, to: number): Promise<boolean> {
    return editPlan((plan, now) => {
      for (const room of [from, to]) enter(plan, room, now);
      addExit(plan, from, name, to);
    });
  }

  function removePlannedExit(from: number, name: string, to: number): Promise<boolean> {
    return editPlan((plan) => removeExit(plan, from, name, to));
  }

  // ---- displayed field edits ---------------------------------------------
  //
  // A field remembers the plan's text that it started from. When it is saved,
  // the edit compares that text with the plan's: a field that another change
  // took keeps what was typed and shows both, for an explicit choice. Fields
  // that nobody typed in follow the plan.

  /** The last edit of each room. What was typed and is not in the plan is there again. */
  const planEdits = reactive(new Map<number, PlanRoomEdit>());

  /** What the plan says in a room's fields. A name that is only the number is no name. */
  function entryTexts(entry: WorldPlan["rooms"][string]) {
    return { title: entry.titleIsDefault ? "" : entry.title, brief: entry.description };
  }
  /** Undefined for a room that is gone. */
  function planTexts(room: number) {
    const entry = plan.value?.rooms[String(room)];
    if (entry) return entryTexts(entry);
    return inTheGame(room) ? { title: "", brief: "" } : undefined;
  }

  const unsavedText = computed(
    () =>
      [...planEdits.values()].find(({ room, title, brief }) => {
        const texts = planTexts(room);
        const waits = ({ draft, base }: PlanFieldEdit, now: string | undefined) =>
          draft !== base && draft.trim() !== now;
        return (!!title.draft.trim() && waits(title, texts?.title)) || waits(brief, texts?.brief);
      })?.room ?? unsavedNote.value,
  );

  /**
   * What was typed for a room goes with it. A room of the game stays when Undo takes its entry out
   * of the plan. In Play the Agent's plan says nothing about that.
   */
  watch(plan, (now, before) => {
    if (!now || !deps.getProjectSession()) return;
    for (const [room, edit] of planEdits) {
      if (!before?.rooms[String(room)] || planTexts(room)) continue;
      edit.gone = true;
      planEdits.delete(room);
    }
  });

  function beginPlanEdit(room: number): PlanRoomEdit | null {
    const texts = canPlan.value && planTexts(room);
    if (!texts) return null;
    let edit = planEdits.get(room);
    if (edit) syncPlanEdit(edit);
    else {
      const field = (text: string) => ({ draft: text, base: text, conflict: null, sent: [] });
      planEdits.set(room, { room, title: field(texts.title), brief: field(texts.brief) });
      edit = planEdits.get(room)!;
    }
    return edit;
  }

  function syncPlanEdit(edit: PlanRoomEdit): void {
    const texts = planTexts(edit.room);
    if (!texts) return;
    for (const field of ["title", "brief"] as const) {
      const f = edit[field];
      if (f.sent.length) continue; // the last one that lands brings the field up to date
      const current = texts[field];
      if (f.draft === f.base || f.draft === current) f.draft = f.base = current;
      f.conflict = current === f.base ? null : current;
    }
  }

  /** Put the typed text into the plan, if the plan still has `expect` or what was sent after it. */
  async function writePlanField(
    edit: PlanRoomEdit,
    field: "title" | "brief",
    expect: string,
  ): Promise<void> {
    const f = edit[field];
    const typed = f.draft.trim();
    const mine = [expect, ...f.sent, typed];
    f.sent.push(typed);
    let taken: string | null = null;
    const landed = await editPlan((plan, project) => {
      if (edit.gone) return;
      const entry = plan.rooms[String(edit.room)];
      const now = entry && entryTexts(entry)[field];
      if (now !== undefined && !mine.includes(now)) taken = now;
      else {
        enter(plan, edit.room, project);
        if (field === "title") renameRoom(plan, edit.room, typed);
        else describeRoom(plan, edit.room, typed);
      }
    });
    f.sent.shift();
    if (landed) f.conflict = taken;
    if (landed && taken === null) {
      f.base = typed;
      // Text typed meanwhile stays.
      if (f.draft.trim() === typed) f.draft = typed;
    }
    syncPlanEdit(edit);
  }

  async function commitPlanField(
    edit: PlanRoomEdit | null,
    field: "title" | "brief",
  ): Promise<void> {
    if (!edit || edit.gone) return;
    const { draft, base, sent } = edit[field];
    const last = sent.at(-1) ?? base;
    if (draft === last) return;
    // A room keeps its name when somebody empties the field.
    if (field === "title" && !draft.trim()) edit.title.draft = last;
    else await writePlanField(edit, field, base);
  }

  async function resolvePlanField(
    edit: PlanRoomEdit | null,
    field: "title" | "brief",
    keep: "mine" | "plan",
  ): Promise<void> {
    if (!edit) return;
    const f = edit[field];
    if (f.conflict === null) return;
    // The plan can have moved on again since the creator saw its text.
    if (keep === "mine") return writePlanField(edit, field, f.conflict);
    f.draft = f.base = f.conflict;
    f.conflict = null;
  }

  return {
    analysisStatus,
    open,
    selected,
    journal,
    graph,
    drawn,
    experience,
    currentRoom,
    unsaved,
    storageError,
    thumbVersion,
    layoutVersion,
    openMap,
    closeMap,
    showTab,
    positionFor,
    previewNode,
    moveNode,
    resetLayout,
    noteFor,
    setNote,
    addNoteToRoom,
    exitNotes,
    setExitNote,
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
    followCopy,
    retrySave,
    storedSidecar,
    planError,
    buildingRoom,
    buildWaits,
    canPlan,
    buildPlannedRoom,
    plannedEntry,
    beginPlanEdit,
    syncPlanEdit,
    unsavedText,
    commitPlanField,
    resolvePlanField,
    addPlannedRoom,
    removePlannedRoom,
    addPlannedExit,
    removePlannedExit,
  };
}

export type { RoomMapSidecar };
