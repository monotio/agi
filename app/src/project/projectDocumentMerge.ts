import { sameProjectContent, type ProjectContent } from "../../../src/authoring/projectContent.ts";

/**
 * Documents the game and an unsaved edit both add entries to: a new room writes its title,
 * its names and its music beside whatever the creator changed. Their edits merge entry by
 * entry, so neither side's additions are lost and no other part has to wait for them.
 */
export interface MergedDocument {
  readonly content: ProjectContent | null;
  /**
   * The creator's version stayed where the two sides differ: one entry changed on both
   * sides, or the document could not be merged and the edit stayed whole.
   */
  readonly overlap: boolean;
}

type Json = Record<string, unknown>;

/** Lists whose items carry a name of their own merge item by item under that name. */
const ITEM_NAME: Record<string, string> = { tests: "name", references: "id" };

/**
 * Whether the entry at `path` travels whole. Its fields only make sense together: a binding's
 * kind and number, a tune's revision and tempo, a test's room and steps. When both sides
 * changed such an entry they overlap. A room is the exception: its description and each of
 * its exits change by themselves, and its title travels with the mark of a default title.
 */
function travelsWhole(key: string, path: readonly string[]): boolean {
  if (key !== "world") return path.length === (key === "tests" || key === "images" ? 2 : 1);
  if (path[0] !== "rooms") return path.length === 2;
  return path.length === (path[2] === "exits" ? 4 : 3);
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, ordered(entry)]),
    );
  return value;
}

const same = (a: unknown, b: unknown): boolean =>
  JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));

/** Launch configurations are saved project metadata; the rest of the world needs Update. */
export function sameWorldGameContent(
  a: ProjectContent | null | undefined,
  b: ProjectContent | null | undefined,
): boolean {
  if (sameProjectContent(a, b)) return true;
  try {
    const [before, after] = [a, b].map((side) => JSON.parse(String(side ?? "{}")) as unknown);
    if (!isRecord(before) || !isRecord(after)) return false;
    delete before["launches"];
    delete after["launches"];
    return same(before, after);
  } catch {
    return false;
  }
}

/** A list of uniquely named records, as a record by name in list order. */
function named(value: unknown, name: string | undefined): Json | undefined {
  if (name === undefined || !Array.isArray(value)) return undefined;
  const items: Json = {};
  for (const item of value) {
    if (!isRecord(item)) return undefined;
    const id = item[name];
    if (typeof id !== "string" || Object.hasOwn(items, id)) return undefined;
    items[id] = item;
  }
  return items;
}

/**
 * Merge an unsaved edit of a JSON document with the game's version of it.
 *
 * With `base` (the text the edit was typed over) each entry follows whichever side changed
 * it. Without it, every entry only one side has is kept: an entry the creator deleted can
 * come back, and one the game added cannot be lost. Where both sides changed one entry the
 * creator's stays. A document that is not JSON of the same shape keeps the edit whole.
 *
 * An unsaved World holds no Launches, so the game's stay. Between two `saved` Worlds they merge as
 * one list per room, and `overlap` says that both changed one list.
 */
export function mergeDocumentDraft(
  key: string,
  base: { readonly content: ProjectContent | undefined } | undefined,
  game: ProjectContent | undefined,
  draft: ProjectContent | null,
  saved = false,
): MergedDocument {
  if (typeof draft !== "string" || (game !== undefined && typeof game !== "string"))
    return { content: draft, overlap: game !== undefined };
  if (base !== undefined && base.content !== undefined && typeof base.content !== "string")
    base = undefined;
  const itemName = ITEM_NAME[key];
  let overlap = false;
  const absent = Symbol("absent");
  function merge(b: unknown, n: unknown, l: unknown, path: readonly string[]): unknown {
    if (l === absent) {
      // The creator has no such entry. One the game added, or changed since, stays in the game.
      if (b === absent || base === undefined) return n;
      if (n !== absent && !same(b, n)) overlap = true;
      return absent;
    }
    if (n === absent) {
      // Only the creator has it, unless the game removed an entry the creator left alone.
      if (b === absent || base === undefined) return l;
      if (!same(b, l)) overlap = true;
      // Over a game without the document, its own fields stay: a World without facts is refused.
      else if (game !== undefined || path.length > 1 || travelsWhole(key, path)) return absent;
      return l;
    }
    if (same(n, l)) return n;
    if (b !== absent && base !== undefined) {
      if (same(b, l)) return n;
      if (same(b, n)) return l;
    }
    if (travelsWhole(key, path)) {
      overlap = true;
      return l;
    }
    // Lists of named items merge as records by name and come back as lists.
    const listed = [named(n, itemName), named(l, itemName)];
    const [nf, lf] = listed[0] && listed[1] ? listed : [n, l];
    if (isRecord(nf) && isRecord(lf)) {
      const bf = listed[0] && listed[1] ? named(b, itemName) : b;
      const before = isRecord(bf) ? bf : {};
      const merged: Json = {};
      const room = key === "world" && path.length === 2 && path[0] === "rooms";
      const of = (side: Json, entry: string): unknown =>
        !Object.hasOwn(side, entry)
          ? absent
          : room && entry === "title"
            ? [side[entry], side["titleIsDefault"] === true]
            : side[entry];
      for (const entry of new Set([...Object.keys(nf), ...Object.keys(lf)])) {
        if (room && entry === "titleIsDefault") continue;
        const value = merge(of(before, entry), of(nf, entry), of(lf, entry), [...path, entry]);
        if (value === absent) continue;
        if (room && entry === "title") {
          const [title, isDefault] = value as [unknown, boolean];
          merged[entry] = title;
          if (isDefault) merged["titleIsDefault"] = true;
        } else merged[entry] = value;
      }
      return listed[0] && listed[1] ? Object.values(merged) : merged;
    }
    overlap = true;
    return l;
  }
  try {
    const local: unknown = JSON.parse(draft);
    const empty: unknown = Array.isArray(local) ? [] : {};
    const next: unknown = game === undefined ? empty : JSON.parse(game);
    const before: unknown =
      base === undefined
        ? absent
        : base.content === undefined
          ? empty
          : JSON.parse(base.content as string);
    let sameList: boolean | undefined;
    if (key === "world" && saved) {
      const sides = [before, next, local];
      if (!sides.every(isRecord)) throw new Error("Expected world JSON.");
      const [b, n, l] = sides.map((side) => side["launches"] ?? {});
      const lists = merge(b, n, l, ["launches"]);
      if (same(lists, {})) delete sides[1]!["launches"];
      else sides[1]!["launches"] = lists;
      sameList = overlap;
    }
    if (key === "world" && isRecord(local) && isRecord(next)) {
      // Launches are saved with the game and are never part of an edit.
      delete local["launches"];
      if (isRecord(before)) delete before["launches"];
    }
    const launches = isRecord(next) && key === "world" ? next["launches"] : undefined;
    if (launches !== undefined) delete (next as Json)["launches"];
    const merged = merge(before, next, local, []);
    if (key === "world" && isRecord(merged) && launches !== undefined)
      merged["launches"] = launches;
    if (launches !== undefined) (next as Json)["launches"] = launches;
    // Text the game or the creator already has stays byte for byte.
    const content =
      game !== undefined && same(merged, JSON.parse(game))
        ? game
        : same(merged, JSON.parse(draft))
          ? draft
          : JSON.stringify(merged);
    return { content, overlap: sameList ?? overlap };
  } catch {
    // With no such document in the game, nothing of the game's is at stake.
    return { content: draft, overlap: game !== undefined };
  }
}
