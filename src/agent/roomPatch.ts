import { openContainer } from "../container/container.ts";
import { disassembleLogic } from "../logic/disassembler.ts";
import { renderPicture } from "../picture/renderer.ts";
import { parseSound } from "../sound/sound.ts";
import {
  createPictureSurface,
  RESOURCE_KINDS,
  type GameContainer,
  type ResourceKind,
} from "../types.ts";
import { parseView } from "../view/view.ts";
import { detectProfile, type AgiProfile, type ProfileId } from "../runtime/profile.ts";

import { validateRoomInventory } from "./inventory.ts";
import { parseGameTests } from "./gameTestFormat.ts";

export interface RoomPatch {
  objects?: Uint8Array;
  /** Stored game tests written while authoring the room (TESTS.JSON). */
  tests?: Uint8Array;
  resources: { kind: ResourceKind; num: number; payload: Uint8Array }[];
  /** The whole dictionary, when the room adds to it. */
  words?: [string, number][];
}

/**
 * Validate the entire response, including container capacity, before any live
 * write. The room number is context, not an authority boundary: a turn may
 * rewrite other already-built resources — a source room gaining a planned exit,
 * a shared logic — as long as every payload parses, existing word group ids and
 * inventory bindings stay stable, and the requested room ends up playable. Any
 * rejection lands before `resources` is returned, so callers either commit the
 * whole staged set or nothing. Payloads are checked under `profile`, the
 * game's effective interpreter, or the one its files identify.
 */
export function prepareRoomPatch(
  container: GameContainer,
  room: number,
  response: string,
  dictionary: ReadonlyMap<string, number>,
  profile?: ProfileId | AgiProfile,
): RoomPatch {
  const raw = JSON.parse(response);
  if (!raw || raw.room !== room || !Array.isArray(raw.resources) || raw.resources.length > 256) {
    throw new Error("Invalid room authoring response");
  }
  const words: [string, number][] = raw.words ?? [...dictionary];
  if (
    !Array.isArray(words) ||
    words.some(
      (entry) =>
        !Array.isArray(entry) ||
        entry.length !== 2 ||
        typeof entry[0] !== "string" ||
        !Number.isInteger(entry[1]) ||
        entry[1] < 0 ||
        entry[1] > 65535,
    )
  ) {
    throw new Error("Invalid room WORDS");
  }
  const nextDictionary = new Map(words);
  for (const [word, id] of dictionary) {
    if (nextDictionary.get(word) !== id) throw new Error("Room authoring changed existing WORDS");
  }
  const effective = detectProfile(container.files, profile);
  const staged = openContainer(container.files, { profile: effective });
  const resources: RoomPatch["resources"] = [];
  const seen = new Set<string>();
  for (const resource of raw.resources) {
    if (
      !resource ||
      !RESOURCE_KINDS.includes(resource.kind) ||
      !Number.isInteger(resource.num) ||
      resource.num < 0 ||
      resource.num > 255 ||
      !Array.isArray(resource.data) ||
      resource.data.length === 0 ||
      resource.data.length > 65535 ||
      resource.data.some(
        (byte: unknown) =>
          typeof byte !== "number" || !Number.isInteger(byte) || byte < 0 || byte > 255,
      )
    ) {
      throw new Error("Invalid room resource");
    }
    const { kind, num } = resource as { kind: ResourceKind; num: number };
    const key = `${kind}:${num}`;
    if (seen.has(key)) throw new Error("Duplicate room resource");
    seen.add(key);
    const payload = new Uint8Array(resource.data);
    if (kind === "logic") {
      const source = disassembleLogic(payload, { dictionary: nextDictionary, profile: effective });
      if (source.includes("// !!")) throw new Error("Invalid AGI logic in room response");
    } else if (kind === "picture")
      renderPicture(payload, createPictureSurface(), { profile: effective });
    else if (kind === "view") parseView(payload, effective);
    else parseSound(payload);
    staged.putResource(kind, num, payload);
    resources.push({ kind, num, payload });
  }
  if (!staged.getResource("logic", room) || !staged.getResource("picture", room)) {
    throw new Error("Room authoring did not supply logic and picture");
  }
  let objects: Uint8Array | undefined;
  if (raw.objects !== undefined) {
    if (
      !Array.isArray(raw.objects) ||
      raw.objects.length > 65535 ||
      raw.objects.some(
        (b: unknown) => typeof b !== "number" || !Number.isInteger(b) || b < 0 || b > 255,
      )
    )
      throw new Error("Invalid room inventory bytes");
    objects = new Uint8Array(raw.objects);
    validateRoomInventory(container.files.get("OBJECT"), objects, effective);
  }
  let tests: Uint8Array | undefined;
  if (raw.tests !== undefined) {
    if (
      !Array.isArray(raw.tests) ||
      raw.tests.length > 262144 ||
      raw.tests.some(
        (b: unknown) => typeof b !== "number" || !Number.isInteger(b) || b < 0 || b > 255,
      )
    )
      throw new Error("Invalid game test bytes");
    tests = new Uint8Array(raw.tests);
    parseGameTests(tests);
  }
  return {
    resources,
    ...(nextDictionary.size !== dictionary.size ? { words } : {}),
    ...(objects ? { objects } : {}),
    ...(tests ? { tests } : {}),
  };
}
