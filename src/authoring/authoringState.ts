import { readWorldLaunches, type WorldLaunches } from "./launches.ts";

/** Portable authoring intent and stable names; game behavior remains in AGI resources. */
export type BindingKind =
  "logic" | "picture" | "view" | "sound" | "flag" | "variable" | "object" | "inventory" | "message";
export interface AuthoringState {
  version: 1;
  /** Authored musical intent, usable only while the compiled SOUND revision matches. */
  music?: Record<string, { revision: string; tempo: number }>;
  bindings: Record<
    string,
    {
      kind: BindingKind;
      num: number;
      logic?: number;
      evidence?: {
        logic: number;
        line: number;
        role: string;
        text: string;
        nearbyMessages: string[];
      }[];
    }
  >;
  world: {
    rooms: Record<
      string,
      { title: string; description: string; exits: Record<string, number>; titleIsDefault?: true }
    >;
    facts: Record<string, string>;
    quests: Record<string, { description: string; requires: string[]; completedFlag?: string }>;
    /** Per-room launch configurations; absent means none are saved. */
    launches?: WorldLaunches;
  };
}

export function createAuthoringState(): AuthoringState {
  return { version: 1, bindings: {}, world: { rooms: {}, facts: {}, quests: {} } };
}

/** Cheap FNV-1a cache hint for optimistic edits — never an identity. */
export function resourceCacheHint(payload: Uint8Array | null): string {
  if (payload === null) return "absent";
  let hash = 0x811c9dc5;
  for (const byte of payload) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return `${payload.length}-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Cheap FNV-1a cache hint over the whole file set — reported as
 * `origin.resourceSet` so a result records which staged resources it
 * describes. A hint, never an identity: `ResourceRevision` names the bytes.
 */
export function resourceSetHint(state: { getFiles(): Map<string, Uint8Array> }): string {
  let hash = 0x811c9dc5;
  let total = 0;
  for (const [name, bytes] of [...state.getFiles()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    for (let i = 0; i < name.length; i++)
      hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ 0xff, 0x01000193) >>> 0;
    for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
    total += name.length + bytes.length;
  }
  return `${total}-${hash.toString(16).padStart(8, "0")}`;
}

/**
 * Revision for the editable source snapshot. Covers the exact text the agent
 * was shown plus everything that changes how it compiles — resource bytes,
 * interpreter profile, and the dictionary entries and named bindings the text
 * uses — not only bytes.
 * Formatting-only drift and stale tokens alike invalidate pending edits.
 */
export function sourceRevision(
  payload: Uint8Array | null,
  source: string,
  context: { profile: string; words: readonly string[]; bindings: unknown },
): string {
  let hash = 0x811c9dc5;
  const feed = (text: string) => {
    for (let i = 0; i < text.length; i++)
      hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
    hash = Math.imul(hash ^ 0xff, 0x01000193) >>> 0;
  };
  feed(resourceCacheHint(payload));
  feed(source);
  feed(context.profile);
  for (const word of context.words) feed(word);
  feed(JSON.stringify(context.bindings));
  return `${source.length}-${hash.toString(16).padStart(8, "0")}`;
}

const RESERVED_KEYS = ["__proto__", "constructor", "prototype"];

/** Whether a name can be stored in an authoring bindings document. */
export function isBindingName(name: string): boolean {
  return /^[a-z][a-z0-9_]{0,63}$/.test(name) && !RESERVED_KEYS.includes(name);
}

function record(value: unknown, label: string, limit: number): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid ${label}: expected an object.`);
  const entries = Object.entries(value);
  if (entries.length > limit || entries.some(([key]) => RESERVED_KEYS.includes(key)))
    throw new Error(`Invalid ${label}: too many entries or reserved name.`);
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 4000): string {
  if (typeof value !== "string" || value.length > max)
    throw new Error(`Invalid ${label}: expected text of at most ${max} characters.`);
  return value;
}

/** Validate imported/project state and return a detached, explicitly selected structure. */
export function validateAuthoringState(value: unknown): AuthoringState {
  const raw = record(value, "authoring state", 8);
  if (raw["version"] !== 1) throw new Error("Unsupported authoring state version.");
  const result = createAuthoringState();
  if (raw["music"] !== undefined) {
    const music: NonNullable<AuthoringState["music"]> = {};
    for (const [num, entry] of Object.entries(record(raw["music"], "music", 256))) {
      const item = record(entry, "music entry", 2);
      if (
        !/^(0|[1-9]\d{0,2})$/.test(num) ||
        Number(num) > 255 ||
        typeof item["tempo"] !== "number" ||
        !Number.isFinite(item["tempo"]) ||
        item["tempo"] < 40 ||
        item["tempo"] > 240 ||
        typeof item["revision"] !== "string" ||
        !/^\d{1,6}-[0-9a-f]{8}$/.test(item["revision"])
      )
        throw new Error(`Invalid music metadata for sound '${num}'.`);
      music[num] = { revision: item["revision"], tempo: item["tempo"] };
    }
    result.music = music;
  }
  for (const [name, entry] of Object.entries(record(raw["bindings"], "bindings", 1536))) {
    const item = record(entry, "binding", 5);
    if (
      !isBindingName(name) ||
      ![
        "logic",
        "picture",
        "view",
        "sound",
        "flag",
        "variable",
        "object",
        "inventory",
        "message",
      ].includes(String(item["kind"])) ||
      !Number.isInteger(item["num"]) ||
      Number(item["num"]) < 0 ||
      Number(item["num"]) > 255
    )
      throw new Error(`Invalid binding '${name}'.`);
    if (
      item["kind"] === "message" &&
      (!Number.isInteger(item["logic"]) || Number(item["logic"]) < 0 || Number(item["logic"]) > 255)
    )
      throw new Error(`Message binding '${name}' needs a LOGIC number.`);
    let evidence: NonNullable<AuthoringState["bindings"][string]["evidence"]> | undefined;
    if (item["evidence"] !== undefined) {
      if (!Array.isArray(item["evidence"]) || item["evidence"].length > 256)
        throw new Error(`Invalid naming evidence for '${name}'.`);
      evidence = item["evidence"].map((value) => {
        const proof = record(value, "naming evidence", 5);
        if (
          !Number.isInteger(proof["logic"]) ||
          Number(proof["logic"]) < 0 ||
          Number(proof["logic"]) > 255 ||
          !Number.isInteger(proof["line"]) ||
          Number(proof["line"]) < 1 ||
          // Legacy naming evidence remains readable without rewriting its saved roles.
          !["Changed", "Read", "Used", "Set", "Checked"].includes(String(proof["role"])) ||
          typeof proof["text"] !== "string" ||
          !Array.isArray(proof["nearbyMessages"]) ||
          proof["nearbyMessages"].some((message) => typeof message !== "string")
        )
          throw new Error(`Invalid naming evidence for '${name}'.`);
        return {
          logic: Number(proof["logic"]),
          line: Number(proof["line"]),
          role: String(proof["role"]),
          text: proof["text"],
          nearbyMessages: proof["nearbyMessages"] as string[],
        };
      });
    }
    result.bindings[name] = {
      kind: item["kind"] as BindingKind,
      num: Number(item["num"]),
      ...(item["kind"] === "message" ? { logic: Number(item["logic"]) } : {}),
      ...(evidence ? { evidence } : {}),
    };
  }
  const world = record(raw["world"], "world", 4);
  // A game that came without a plan has only its Launches here.
  const rooms = world["rooms"] === undefined ? {} : record(world["rooms"], "rooms", 255);
  for (const [num, entry] of Object.entries(rooms)) {
    if (!/^\d+$/.test(num) || Number(num) < 1 || Number(num) > 255)
      throw new Error(`Invalid room '${num}'.`);
    const item = record(entry, "room", 5);
    const exits: Record<string, number> = {};
    for (const [name, destination] of Object.entries(record(item["exits"], "exits", 32))) {
      if (!Number.isInteger(destination) || Number(destination) < 1 || Number(destination) > 255)
        throw new Error(`Invalid exit '${name}'.`);
      exits[text(name, "exit name", 80)] = Number(destination);
    }
    result.world.rooms[num] = {
      title: text(item["title"], "room title", 160),
      ...(item["titleIsDefault"] === true ? { titleIsDefault: true as const } : {}),
      description: text(item["description"], "room description"),
      exits,
    };
  }
  // Version 1.3.5 could save a World without its facts and quests, and then refused the game.
  for (const [name, value] of Object.entries(record(world["facts"] ?? {}, "facts", 512)))
    result.world.facts[text(name, "fact name", 80)] = text(value, "fact");
  for (const [name, entry] of Object.entries(record(world["quests"] ?? {}, "quests", 256))) {
    const item = record(entry, "quest", 5);
    const requires = item["requires"];
    if (!Array.isArray(requires) || requires.length > 64)
      throw new Error(`Invalid quest dependencies for '${name}'.`);
    result.world.quests[text(name, "quest name", 80)] = {
      description: text(item["description"], "quest description"),
      requires: requires.map((value) => text(value, "quest dependency", 80)),
      ...(item["completedFlag"] === undefined
        ? {}
        : { completedFlag: text(item["completedFlag"], "completion flag", 64) }),
    };
  }
  if (world["launches"] !== undefined) result.world.launches = readWorldLaunches(world["launches"]);
  return result;
}
