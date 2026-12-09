/**
 * Original interpreter files, separate from the released host save codec.
 * Load this module with import() when an original file is requested.
 * Binary evidence: docs/fidelity.md, "Original save-file interoperability".
 */
import type { Engine } from "./engine.ts";
import type { AgiProfile } from "./profile.ts";
import {
  block1Layout,
  decodeHostImage,
  decodeSave,
  encodeSave,
  type SaveState,
  type Block1Layout,
} from "./persistence.ts";

// [original flag, portable flag, inverted]. The same assignments occur in
// the PC handlers and the independently decoded Amiga/IIgs handlers.
const FLAGS: readonly (readonly [number, number, boolean])[] = [
  [0x0001, 0x0001, false],
  [0x0002, 0x0020, true],
  [0x0004, 0x0008, false],
  [0x0008, 0x0010, true],
  [0x0010, 0x0400, true],
  [0x0020, 0x0004, false],
  [0x0040, 0x0002, false],
  [0x0100, 0x0100, false],
  [0x0200, 0x0040, true],
  [0x0400, 0x0800, false],
  [0x0800, 0x0200, false],
  [0x1000, 0x1000, false],
  [0x2000, 0x0080, false],
  [0x4000, 0x2000, false],
];
// PC has no native click motion (portable mode 4). Engine profiles set it only
// for IIgs and Amiga 2.31x, whose native codecs bypass this PC mapping.
const MOTION = [0, 3, 2, 1] as const;
const CYCLE = [0, 3, 1, 2] as const;

interface Source {
  profile: string;
  blocks: Uint8Array[];
  strings: string[];
  resume: string;
}

// Reserved bytes belong to a decoded document. They never enter host archives
// or change the engine's released replay state.
const sources = new WeakMap<SaveState, Source>();

function nativeProfile(profile: AgiProfile): AgiProfile {
  if (profile.id === "2.001")
    throw new RangeError("Interpreter 2.001 saves disk sectors; it has no standalone .SAV file");
  if (profile.id === "2.230") return { ...profile, saveBlocks: 4 };
  if (["amiga-2.310", "amiga-2.316", "amiga-2.333"].includes(profile.id))
    return { ...profile, saveBlock3Xor: true };
  return profile;
}

function word(bytes: Uint8Array, at: number, be = false): number {
  return be ? (bytes[at]! << 8) | bytes[at + 1]! : bytes[at]! | (bytes[at + 1]! << 8);
}

function blocksOf(bytes: Uint8Array, profile: AgiProfile, released = false): Uint8Array[] {
  if (bytes.length < 31) throw new RangeError("Original save ends inside its description");
  const be = released && profile.id === "iigs-1.014";
  const blocks: Uint8Array[] = [];
  let at = 31;
  for (let i = 0; i < profile.saveBlocks; i++) {
    if (at + 2 > bytes.length) throw new RangeError(`Original save ends before block ${i + 1}`);
    const size = word(bytes, at, be);
    if (at + 2 + size > bytes.length)
      throw new RangeError(`Original save ends inside block ${i + 1}`);
    blocks.push(bytes.slice(at + 2, at + 2 + size));
    at += 2 + size;
  }
  if (at !== bytes.length) throw new RangeError("Original save has trailing bytes");
  return blocks;
}

function envelope(header: Uint8Array, blocks: readonly Uint8Array[], be: boolean): Uint8Array {
  const result = new Uint8Array(31 + blocks.reduce((n, block) => n + 2 + block.length, 0));
  result.set(header.subarray(0, 31));
  let at = 31;
  for (const block of blocks) {
    if (block.length > 0xffff) throw new RangeError("Original save block exceeds 65535 bytes");
    result[at + (be ? 1 : 0)] = block.length & 0xff;
    result[at + (be ? 0 : 1)] = block.length >>> 8;
    result.set(block, at + 2);
    at += block.length + 2;
  }
  return result;
}

function reverseFlagBytes(blocks: Uint8Array[], layout: Block1Layout): void {
  if (layout.kind !== "pc") return;
  const state = blocks[0]!;
  const flags = 0x107;
  // PC Set/Reset use 0x80 >> (n & 7). Amiga, IIgs and the released host
  // codec use 1 << (n & 7); reverse only the original PC flag bank.
  for (let at = flags; at < flags + 32; at++) {
    let value = state[at]!;
    value = ((value & 0x55) << 1) | ((value >>> 1) & 0x55);
    value = ((value & 0x33) << 2) | ((value >>> 2) & 0x33);
    state[at] = (value << 4) | (value >>> 4);
  }
}

/** Decode an original file to portable game state, retaining its unmodeled bytes. */
export function decodeOriginalSav(bytes: Uint8Array, profile: AgiProfile): SaveState {
  const native = nativeProfile(profile);
  const blocks = blocksOf(bytes, native);
  if (native.saveBlocks >= 5) {
    const resume = blocks.at(-1)!;
    const be = block1Layout(native).kind === "amiga";
    if (
      resume.length < 8 ||
      resume.length % 4 !== 0 ||
      word(resume, 0, be) !== 0 ||
      word(resume, resume.length - 4, be) !== 0xffff
    )
      throw new RangeError("Original save logic-resume head or terminator is invalid");
    for (let at = 4; at < resume.length - 4; at += 4)
      if (word(resume, at, be) > 255)
        throw new RangeError("Original save logic-resume number exceeds 255");
  }
  // Released IIgs host images use big-endian lengths. The original writer
  // emits low then high, like PC and Amiga; only the envelope is converted.
  const released = blocks.map((block) => block.slice());
  reverseFlagBytes(released, block1Layout(native));
  const state = decodeSave(envelope(bytes, released, native.id === "iigs-1.014"), native);
  if (block1Layout(native).kind === "pc") {
    for (let i = 0; i < state.objects.length; i++) {
      const object = state.objects[i]!;
      const original = object.state;
      object.state = 0;
      for (const [bit, portable, inverted] of FLAGS)
        if (Boolean(original & bit) !== inverted) object.state |= portable;
      const motion = MOTION.indexOf(object.motionMode as (typeof MOTION)[number]);
      const cycle = CYCLE.indexOf(object.cycleMode as (typeof CYCLE)[number]);
      if (motion < 0 || cycle < 0) throw new RangeError("Original save object mode is invalid");
      object.motionMode = motion;
      object.cycleMode = cycle;
      object.raw = blocks[1]!.slice(i * 43, (i + 1) * 43);
    }
  }
  sources.set(state, {
    profile: profile.id,
    blocks,
    strings: [...state.strings],
    resume: JSON.stringify(state.logicResume),
  });
  return state;
}

/**
 * Write an original file. A decoded state retains description tails, unused
 * string bytes, native reference tokens and unmapped object bits. A new state
 * emits zero reference tokens; the original restore rebuilds its view pointers.
 */
export function encodeOriginalSav(state: SaveState, profile: AgiProfile): Uint8Array {
  const native = nativeProfile(profile);
  const layout = block1Layout(native);
  const objects = state.objects.map((object) => {
    if (layout.kind !== "pc") return object;
    let flags = object.raw?.length === 43 ? word(object.raw, 0x25) & 0x8080 : 0;
    for (const [bit, portable, inverted] of FLAGS)
      if (Boolean(object.state & portable) !== inverted) flags |= bit;
    if (object.motionMode === 4)
      throw new RangeError("Click motion cannot be represented in an original PC save");
    const motionMode = MOTION[object.motionMode];
    const cycleMode = CYCLE[object.cycleMode];
    if (motionMode === undefined || cycleMode === undefined)
      throw new RangeError("Object mode cannot be represented in an original PC save");
    return { ...object, state: flags, motionMode, cycleMode };
  });
  const encoded = encodeSave({ ...state, objects }, native);
  const blocks = blocksOf(encoded, native, true);
  reverseFlagBytes(blocks, layout);
  const source = sources.get(state);
  if (source && source.profile !== profile.id)
    throw new RangeError("Original save state belongs to a different interpreter profile");
  if (source) {
    const stateIndex = layout.kind === "iigs" ? 1 : 0;
    const strings =
      layout.kind === "pc"
        ? 7 +
          256 +
          32 +
          4 +
          (layout.middle === "early" ? 28 : 24) +
          (layout.keyMapEntries + layout.keyMapReserved) * 4 +
          4
        : layout.strings;
    // The legacy codec clears PC string tails, and truncates unterminated
    // 40-byte strings. An unchanged original record must remain byte-identical.
    for (let i = 0; i < state.strings.length; i++) {
      if (state.strings[i] === source.strings[i])
        blocks[stateIndex]!.set(
          source.blocks[stateIndex]!.subarray(strings + i * 40, strings + (i + 1) * 40),
          strings + i * 40,
        );
    }
    if (native.saveBlocks >= 5 && JSON.stringify(state.logicResume) === source.resume)
      blocks[blocks.length - 1] = source.blocks.at(-1)!;
  }
  const result = envelope(encoded, blocks, false);
  // Avoid the legacy encoder's u16 length wrapping on large object/inventory blocks.
  decodeOriginalSav(result, profile);
  return result;
}

/** Import at a host execution boundary; malformed or foreign files leave the game intact. */
export function importOriginalSav(engine: Engine, bytes: Uint8Array): void {
  const state = decodeOriginalSav(bytes, engine.profile);
  const current = decodeSave(engine.serialize(), engine.profile);
  const itemBytes = engine.readState().inventory.length * engine.profile.inventoryEntryBytes;
  if (!state.signature.every((byte, i) => byte === current.signature[i]))
    throw new RangeError("Original save belongs to a different game signature");
  if (state.objects.length !== current.objects.length)
    throw new RangeError("Original save object allocation differs from this game");
  if (
    state.inventory.length !== current.inventory.length ||
    !state.inventory.every(
      (byte, i) =>
        (i < itemBytes && i % engine.profile.inventoryEntryBytes === 2) ||
        byte === current.inventory[i],
    )
  )
    throw new RangeError("Original save inventory differs from this game");
  const amigaRegion = engine.amigaRegion;
  engine.restoreImage(encodeSave(state, engine.profile));
  engine.amigaRegion = amigaRegion;
}

/** Export a running game at a boundary representable by an original interpreter. */
export function exportOriginalSav(engine: Engine, description?: string): Uint8Array {
  const snapshot = engine.autosaveImage();
  if (snapshot === null) throw new RangeError("Play to a complete room before exporting a save");
  const host = decodeHostImage(snapshot);
  if (host.continuation || engine.modalOpen)
    throw new RangeError("Finish the open game interaction before exporting a save");
  const state = decodeSave(host.image, engine.profile);
  // The host image keeps its released object-record convention; the file
  // carries the records as save.game writes them (raw priority and counts).
  state.objects = decodeSave(engine.serialize(), engine.profile).objects;
  if (description !== undefined) state.description = description;
  return encodeOriginalSav(state, engine.profile);
}

/**
 * Slot save filename scanned by the original interpreter's Restore Game dialog
 * (docs/fidelity.md, "Game signature across restore" and "Amiga save and
 * restore dialogs"): `"%ssg.%d"` on PC (DOS 8.3 uppercase, e.g. `GRSG.1`, or
 * `SG.1` when empty) and Amiga (`SQ2sg.1`, or `sg.1` when empty). Undefined on
 * Apple IIgs (GS/OS file dialog), booter 2.001, or when `signature` has no safe
 * 0–6 character filename stem.
 */
export function originalSavFilename(
  profile: AgiProfile,
  signature: string,
  slot = 1,
): string | undefined {
  if (profile.id === "2.001" || !Number.isInteger(slot) || slot < 1 || slot > 12) return undefined;
  if (!/^[A-Za-z0-9_-]{0,6}$/.test(signature)) return undefined;
  const kind = block1Layout(profile).kind;
  if (kind === "pc") return `${signature.toUpperCase()}SG.${slot}`;
  if (kind === "amiga") return `${signature}sg.${slot}`;
  return undefined;
}
