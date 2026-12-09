/**
 * Pure, framework-free state and event reducer for the live Genesis build showreel.
 *
 * Kept free of engine renderers, sound synthesizers and Vue imports so it can
 * travel with the lazy authoring bundle and stay unit-testable in Node.
 */

type GenesisRoomStage = "planned" | "picture" | "logic" | "tested";

interface GenesisPlannedRoom {
  num: number;
  title: string;
  description: string;
  stage: GenesisRoomStage;
}

interface GenesisShowreelPicture {
  num: number;
  title: string;
  /** Raw AGI PICTURE resource bytes (wrapped via wrapBinary when stored on reactive state). */
  payload: Uint8Array;
  source: "generated" | "vector";
  revision: number;
}

interface GenesisShowreelView {
  num: number;
  /** Raw AGI VIEW resource bytes (wrapped via wrapBinary when stored on reactive state). */
  payload: Uint8Array;
  revision: number;
}

interface GenesisShowreelSound {
  num: number;
  /** Raw AGI SOUND resource bytes (wrapped via wrapBinary when stored on reactive state). */
  payload: Uint8Array;
  revision: number;
}

interface GenesisShowreelLogic {
  num: number;
  lines: readonly string[];
  revision: number;
}

interface GenesisShowreelCounts {
  pictures: number;
  views: number;
  logics: number;
  sounds: number;
  words: number;
  objects: number;
  testsPassed: number;
  testsTotal: number;
}

export interface GenesisShowreelState {
  /** Monotonic mutation counter for lightweight watchers. */
  seq: number;
  rooms: GenesisPlannedRoom[];
  pictures: GenesisShowreelPicture[];
  views: GenesisShowreelView[];
  sounds: GenesisShowreelSound[];
  latestLogic: GenesisShowreelLogic | null;
  latestNote: string | null;
  activeTool: { name: string; label: string; startedAt: number } | null;
  counts: GenesisShowreelCounts;
}

export type GenesisShowreelEvent =
  | { kind: "tool_start"; tool: string; args?: Record<string, unknown>; at?: number }
  | {
      kind: "plan";
      rooms: readonly { num: number; title: string; description: string }[];
    }
  | {
      kind: "picture";
      num: number;
      payload: Uint8Array;
      source: "generated" | "vector";
    }
  | { kind: "view"; num: number; payload: Uint8Array }
  | { kind: "sound"; num: number; payload: Uint8Array }
  | { kind: "logic"; num: number; source: string }
  | { kind: "counts"; words?: number; objects?: number }
  | { kind: "test"; room?: number; passed: number; total: number }
  | { kind: "note"; text: string };

const MAX_PICTURES = 12;
const MAX_VIEWS = 8;
const MAX_SOUNDS = 4;
const MAX_LOGIC_LINES = 14;
const MAX_NOTE_CHARS = 180;

const STAGE_RANK: Record<GenesisRoomStage, number> = {
  planned: 0,
  picture: 1,
  logic: 2,
  tested: 3,
};

function numericArg(args: Record<string, unknown> | undefined, ...keys: string[]): number | null {
  if (!args) return null;
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255) {
      return value;
    }
  }
  return null;
}

/** Calm, plain-English build label for the tool Genesis is running right now. */
export function formatGenesisToolLabel(tool: string, args?: Record<string, unknown>): string {
  const room = numericArg(args, "room", "num");
  const num = numericArg(args, "num", "room");
  switch (tool) {
    case "update_plan":
      return "Planning the rooms…";
    case "reserve_name":
      return "Naming rooms and flags…";
    case "generate_picture_art":
      return room !== null ? `Painting Room ${room}…` : "Painting a room…";
    case "write_picture":
    case "draw_picture_items":
      return room !== null ? `Drawing Room ${room}…` : "Drawing a room…";
    case "generate_view_art":
      return num !== null ? `Painting VIEW ${num} cels…` : "Painting VIEW cels…";
    case "write_view":
    case "edit_cels":
      return num !== null ? `Drawing VIEW ${num} cels…` : "Drawing VIEW cels…";
    case "write_logic":
      return room !== null ? `Writing Room ${room} LOGIC…` : "Writing room LOGIC…";
    case "edit_source": {
      const kind = typeof args?.["kind"] === "string" ? args["kind"] : "";
      if (kind === "picture") return num !== null ? `Refining Room ${num}…` : "Refining a room…";
      return num !== null ? `Refining Room ${num} LOGIC…` : "Refining LOGIC…";
    }
    case "write_music":
    case "write_sound":
      return num !== null ? `Composing SOUND ${num}…` : "Composing music…";
    case "write_words":
      return "Adding WORDS…";
    case "write_objects":
      return "Adding inventory objects…";
    case "write_game_tests":
      return "Writing game tests…";
    case "playtest_room":
    case "run_game_tests":
      return room !== null ? `Playtesting Room ${room}…` : "Playtesting the game…";
    case "finish":
      return "Checking the finished game…";
    default:
      return "Building your adventure…";
  }
}

/** Curate a compact, readable LOGIC excerpt for the slow build ticker. */
export function extractLogicSnippet(source: string, maxLines = MAX_LOGIC_LINES): string[] {
  const raw = source
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"));
  if (raw.length <= maxLines) return raw.map((line) => line.slice(0, 72));
  const interesting = raw.filter(
    (line) =>
      line.startsWith("#message") ||
      line.startsWith("#define") ||
      line.includes("draw.pic") ||
      line.includes("animate.obj") ||
      line.includes("said(") ||
      line.includes("print(") ||
      line.includes("new.room(") ||
      line.includes("sound("),
  );
  const chosen = interesting.length >= 4 ? interesting.slice(0, maxLines) : raw.slice(0, maxLines);
  return chosen.map((line) => line.slice(0, 72));
}

export function createGenesisShowreelState(): GenesisShowreelState {
  return {
    seq: 0,
    rooms: [],
    pictures: [],
    views: [],
    sounds: [],
    latestLogic: null,
    latestNote: null,
    activeTool: null,
    counts: {
      pictures: 0,
      views: 0,
      logics: 0,
      sounds: 0,
      words: 0,
      objects: 0,
      testsPassed: 0,
      testsTotal: 0,
    },
  };
}

function advanceRoomStage(
  rooms: GenesisPlannedRoom[],
  num: number,
  stage: GenesisRoomStage,
): string {
  const existing = rooms.find((room) => room.num === num);
  if (existing) {
    if (STAGE_RANK[stage] > STAGE_RANK[existing.stage]) existing.stage = stage;
    return existing.title;
  }
  if (num > 0) {
    const title = `Room ${num}`;
    rooms.push({ num, title, description: "", stage });
    rooms.sort((a, b) => a.num - b.num);
    return title;
  }
  return `Room ${num}`;
}

function upsertBounded<T extends { num: number; revision: number }>(
  list: T[],
  entry: Omit<T, "revision">,
  max: number,
): boolean {
  const idx = list.findIndex((item) => item.num === entry.num);
  if (idx !== -1) {
    const prev = list[idx]!;
    list[idx] = { ...entry, revision: prev.revision + 1 } as T;
    return false;
  }
  if (list.length >= max) list.shift();
  list.push({ ...entry, revision: 1 } as T);
  return true;
}

/**
 * Apply one ephemeral Genesis event into `state`.
 * Callers storing `state` inside Vue `reactive()` pass `markRaw` as `wrapBinary`
 * so `Uint8Array` payloads are never deep-proxied.
 */
export function applyGenesisShowreelEvent(
  state: GenesisShowreelState,
  event: GenesisShowreelEvent,
  wrapBinary: <T extends object>(value: T) => T = (value) => value,
): void {
  state.seq += 1;
  switch (event.kind) {
    case "tool_start": {
      state.activeTool = {
        name: event.tool,
        label: formatGenesisToolLabel(event.tool, event.args),
        startedAt: event.at ?? Date.now(),
      };
      return;
    }
    case "plan": {
      const priorStages = new Map(state.rooms.map((room) => [room.num, room.stage]));
      state.rooms = event.rooms
        .slice()
        .sort((a, b) => a.num - b.num)
        .map((room) => ({
          num: room.num,
          title: room.title.trim() || `Room ${room.num}`,
          description: room.description.trim(),
          stage: priorStages.get(room.num) ?? "planned",
        }));
      for (const pic of state.pictures) {
        const match = state.rooms.find((room) => room.num === pic.num);
        if (match) pic.title = match.title;
      }
      return;
    }
    case "picture": {
      const title = advanceRoomStage(state.rooms, event.num, "picture");
      const added = upsertBounded(
        state.pictures,
        {
          num: event.num,
          title,
          payload: wrapBinary(event.payload),
          source: event.source,
        },
        MAX_PICTURES,
      );
      if (added) state.counts.pictures += 1;
      return;
    }
    case "view": {
      const added = upsertBounded(
        state.views,
        { num: event.num, payload: wrapBinary(event.payload) },
        MAX_VIEWS,
      );
      if (added) state.counts.views += 1;
      return;
    }
    case "sound": {
      const added = upsertBounded(
        state.sounds,
        { num: event.num, payload: wrapBinary(event.payload) },
        MAX_SOUNDS,
      );
      if (added) state.counts.sounds += 1;
      return;
    }
    case "logic": {
      if (event.num > 0 && event.num < 250) {
        const roomExists = state.rooms.some((room) => room.num === event.num);
        if (roomExists) advanceRoomStage(state.rooms, event.num, "logic");
      }
      const lines = extractLogicSnippet(event.source);
      const nextRev =
        state.latestLogic && state.latestLogic.num === event.num
          ? state.latestLogic.revision + 1
          : 1;
      if (lines.length > 0) {
        state.latestLogic = { num: event.num, lines, revision: nextRev };
      }
      state.counts.logics = Math.max(state.counts.logics + (nextRev === 1 ? 1 : 0), 1);
      return;
    }
    case "counts": {
      if (typeof event.words === "number") state.counts.words = event.words;
      if (typeof event.objects === "number") state.counts.objects = event.objects;
      return;
    }
    case "test": {
      state.counts.testsPassed = Math.max(0, event.passed);
      state.counts.testsTotal = Math.max(0, event.total);
      if (event.total > 0 && event.passed === event.total) {
        if (typeof event.room === "number" && event.room > 0) {
          advanceRoomStage(state.rooms, event.room, "tested");
        } else {
          for (const room of state.rooms) {
            if (room.stage !== "planned") room.stage = "tested";
          }
        }
      }
      return;
    }
    case "note": {
      const clean = event.text.replace(/\s+/g, " ").trim();
      if (clean) {
        state.latestNote =
          clean.length > MAX_NOTE_CHARS ? `${clean.slice(0, MAX_NOTE_CHARS - 1)}…` : clean;
      }
      return;
    }
  }
}
