/**
 * The world map's sidecar: a bounded, versioned record of the room journal
 * and the map's UI data (node positions, notes). It lives in browser storage
 * per game — keyed by the same target the autosave uses — and travels with a
 * project archive as `MAP.JSON`. A published game never carries it.
 *
 * The record is a storage contract, not the canonical plan: `world.rooms`
 * stays in the authoring state; journal observations are append-only facts;
 * the static graph is derived from the resources and never stored.
 */
import { serializeMapSidecar, validateMapSidecar } from "../../../src/agent/roomSidecar.ts";
import type { RoomMapSidecar, RoomObservation } from "../../../src/agent/roomGraph.ts";
import type { ProgressTarget } from "../project/progressTarget.ts";
import { earlierProgressReceiptKey } from "../project/earlierProgressReceipt.ts";

const MAP_PREFIX = "monotio_agi.map.";
const MAX_JOURNAL_ENTRIES = 4096;
const MAX_DISCOVERED_EDGES = 256 * 256 * 5;
const MAX_DISCOVERED_VISITS = 1_000_000;
const MAX_LAYOUT_NODES = 512;
const MAX_NOTES = 512;
/** Where a project archive keeps the sidecar. */
/** Bytes, not just counts: a full journal with notes stays well under this. */
export const MAX_MAP_BYTES = 2 * 1024 * 1024;

export function mapKey(target: string): string {
  return `${MAP_PREFIX}${target}`;
}

export function emptyMapSidecar(): RoomMapSidecar {
  return {
    journal: [],
    discovered: { rooms: {}, edges: [] },
    layout: {},
    notes: {},
    edgeNotes: {},
  };
}

/**
 * The stored sidecar for a game. Missing data is an empty map. Malformed or
 * unsupported data throws — the caller explains a reset or reimport — and the
 * record is left in place so the failure stays visible.
 */
export function readMapSidecar(
  storage: Pick<Storage, "getItem">,
  target: string | ProgressTarget,
): RoomMapSidecar {
  const key = typeof target === "string" ? target : target.locator;
  const raw =
    storage.getItem(mapKey(key)) ??
    (typeof target !== "string" &&
    target.kind === "project" &&
    target.bodyEpoch === "initial" &&
    storage.getItem(earlierProgressReceiptKey(target.project)) === null
      ? storage.getItem(mapKey(target.project))
      : null);
  if (raw === null) return emptyMapSidecar();
  if (raw.length > MAX_MAP_BYTES) throw new Error("Stored map data is too large.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Stored map data is corrupt. Reset the map or reimport the project.");
  }
  try {
    return validateMapSidecar(parsed);
  } catch (error) {
    throw new Error(
      `Stored map data is not readable (${error instanceof Error ? error.message : String(error)}). Reset the map or reimport the project.`,
      { cause: error },
    );
  }
}

/**
 * Write the sidecar. A record already stored under the target must first
 * read through the released schema: unknown, corrupt or oversize data — or
 * a failed read — refuses the write and keeps the stored bytes exactly;
 * removeMapSidecar is the explicit reset. Storage refusal and quota errors
 * are reported, not hidden: the caller keeps the map in memory and offers
 * retry or export. Nothing is reported saved before the write commits.
 */
export function writeMapSidecar(
  storage: Pick<Storage, "getItem" | "setItem">,
  target: string,
  sidecar: RoomMapSidecar,
): boolean {
  try {
    const raw = JSON.stringify(serializeMapSidecar(sidecar));
    if (raw.length > MAX_MAP_BYTES) return false;
    readMapSidecar(storage, target);
    storage.setItem(mapKey(target), raw);
    return true;
  } catch {
    return false;
  }
}

/** Forget a game's map record — the library removal path calls this too. */
export function removeMapSidecar(storage: Pick<Storage, "removeItem">, target: string): void {
  storage.removeItem(mapKey(target));
}

/** The serialized record for a project archive's MAP.JSON entry. */
export function mapArchiveData(sidecar: RoomMapSidecar): string {
  return JSON.stringify(serializeMapSidecar(sidecar));
}

function cloneObservation(entry: RoomObservation): RoomObservation {
  return {
    ...entry,
    gained: [...entry.gained],
    lost: [...entry.lost],
    ...(entry.history ? { history: { ...entry.history } } : {}),
  };
}

function mergeRecord<T>(
  base: Record<string, T>,
  local: Record<string, T>,
  remote: Record<string, T>,
  same: (a: T | undefined, b: T | undefined) => boolean,
  clone: (value: T) => T,
  limit: number,
): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [key, value] of Object.entries(remote)) out[key] = clone(value);
  let size = Object.keys(out).length;
  for (const key of new Set([...Object.keys(base), ...Object.keys(local)])) {
    if (same(base[key], local[key])) continue;
    if (!same(base[key], remote[key])) continue;
    if (Object.hasOwn(local, key)) {
      if (!Object.hasOwn(out, key)) {
        if (size >= limit) continue;
        size++;
      }
      out[key] = clone(local[key]!);
    } else if (Object.hasOwn(out, key)) {
      delete out[key];
      size--;
    }
  }
  return out;
}

/**
 * Put what changed from `base` to `local` on top of a newer stored `remote`
 * record. Keys changed in both keep `remote` so a stale tab never replaces a
 * newer edit; journal entries and discovery counts merge additively.
 */
export function mergeMapSidecar(
  base: RoomMapSidecar,
  local: RoomMapSidecar,
  remote: RoomMapSidecar,
): RoomMapSidecar {
  const baseIds = new Set(base.journal.map((e) => `${e.session}:${e.seq}`));
  const added = local.journal.filter((e) => !baseIds.has(`${e.session}:${e.seq}`));
  const remoteIds = new Set(remote.journal.map((e) => `${e.session}:${e.seq}`));
  let nextSession =
    Math.max(
      remote.journal.reduce((max, e) => Math.max(max, e.session), 0),
      added.reduce((max, e) => Math.max(max, e.session), 0),
    ) + 1;
  const remapped = new Map<number, number>();
  for (const entry of added) {
    if (remoteIds.has(`${entry.session}:${entry.seq}`) && !remapped.has(entry.session))
      remapped.set(entry.session, nextSession++);
  }
  const journal = remote.journal.map(cloneObservation);
  for (const entry of added) {
    const session = remapped.get(entry.session) ?? entry.session;
    journal.push(cloneObservation({ ...entry, session }));
  }
  if (journal.length > MAX_JOURNAL_ENTRIES) journal.splice(0, journal.length - MAX_JOURNAL_ENTRIES);

  const rooms: Record<string, number> = { ...remote.discovered.rooms };
  for (const [room, count] of Object.entries(local.discovered.rooms)) {
    const delta = count - (base.discovered.rooms[room] ?? 0);
    if (delta > 0) rooms[room] = Math.min(MAX_DISCOVERED_VISITS, (rooms[room] ?? 0) + delta);
  }
  const edgeKey = (e: { from: number; to: number; label?: string }) =>
    `${e.from}->${e.to}:${e.label ?? ""}`;
  const baseEdges = new Map(base.discovered.edges.map((e) => [edgeKey(e), e.count]));
  const edges = new Map(remote.discovered.edges.map((e) => [edgeKey(e), { ...e }]));
  for (const edge of local.discovered.edges) {
    const key = edgeKey(edge);
    const delta = edge.count - (baseEdges.get(key) ?? 0);
    if (delta <= 0) continue;
    const existing = edges.get(key);
    if (existing) existing.count += delta;
    else if (edges.size < MAX_DISCOVERED_EDGES) edges.set(key, { ...edge, count: delta });
  }

  return {
    journal,
    discovered: { rooms, edges: [...edges.values()] },
    layout: mergeRecord(
      base.layout,
      local.layout,
      remote.layout,
      (a, b) => a?.x === b?.x && a?.y === b?.y,
      (pos) => ({ ...pos }),
      MAX_LAYOUT_NODES,
    ),
    notes: mergeRecord(
      base.notes,
      local.notes,
      remote.notes,
      (a, b) => a === b,
      (note) => note,
      MAX_NOTES,
    ),
    edgeNotes: mergeRecord(
      base.edgeNotes,
      local.edgeNotes,
      remote.edgeNotes,
      (a, b) => a === b,
      (note) => note,
      MAX_NOTES,
    ),
  };
}

/** A MAP.JSON entry from an archive: missing is an empty map. */
export function readMapArchive(bytes: Uint8Array): RoomMapSidecar {
  if (bytes.length > MAX_MAP_BYTES) throw new Error("MAP.JSON is too large to be map data.");
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error("MAP.JSON contains invalid JSON. Reset the map or reimport the project.");
  }
  try {
    return validateMapSidecar(parsed);
  } catch (error) {
    throw new Error(
      `MAP.JSON is not map data this app understands (${error instanceof Error ? error.message : String(error)}).`,
      { cause: error },
    );
  }
}
