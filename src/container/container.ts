/**
 * AGI split and combined resource containers, per
 * Peter Kelly's agi-re behavioral specification, "Resource Containers" chapter.
 *
 * The container is a mutable in-memory byte-map model: `files` always
 * reflects the current on-disk image and is what adapters persist.
 * Replacements pack the currently indexed records into a fresh image before
 * committing it. Resource IDs and encoded payloads remain stable, while
 * obsolete records are removed during authoring.
 */

import {
  canonicalResourceName,
  RESOURCE_KINDS,
  type GameContainer,
  type ResourceKind,
} from "../types.ts";
import {
  detectProfile,
  type AgiProfile,
  type DirectoryAbsence,
  type ProfileId,
} from "../runtime/profile.ts";
import { toggleMessageEncryption } from "../logic/resource.ts";

/** Directory file per family (v2 split profile). */
export const DIRECTORY_FILES: Readonly<Record<ResourceKind, string>> = {
  logic: "LOGDIR",
  picture: "PICDIR",
  view: "VIEWDIR",
  sound: "SNDDIR",
};

/** A fresh directory holds this many absent entries. */
export const INITIAL_DIRECTORY_ENTRIES = 256;
/** Bytes per directory entry. */
export const ENTRY_BYTES = 3;
/** Directory offsets are 20-bit: a volume must never grow past this size. */
export const VOLUME_MAX_BYTES = 0x000f_ffff;
/** Record payload length is u16le. */
export const PAYLOAD_MAX_BYTES = 0x0000_ffff;
/** Record header: magic(2) + volume(1) + payload length u16le(2). */
export const RECORD_HEADER_BYTES = 5;
/** Volume numbers live in the high nibble of directory byte 0; 0xf is the absent marker. */
const VOLUME_MAX_NUMBER = 0x0e;

const RECORD_MAGIC_0 = 0x12;
const RECORD_MAGIC_1 = 0x34;

export interface ContainerOptions {
  /**
   * Explicit interpreter edition choice (the same override the engine
   * accepts): pins the directory absence policy and the volume number a
   * pack may still write. Detection over the incoming files supplies it
   * when the override is omitted.
   */
  readonly profile?: ProfileId | AgiProfile;
  /** Auto-detected from directory/volume filenames when omitted. */
  readonly kind?: "v2-split" | "v3-combined";
  /** Game prefix for v3 DIR and VOL.N files; empty is valid. */
  readonly prefix?: string;
}

export function detectContainerFormat(files: ReadonlyMap<string, Uint8Array>): {
  kind: "v2-split" | "v3-combined";
  prefix: string;
} {
  const splitNames = new Set(Object.values(DIRECTORY_FILES));
  const names = [...files.keys()].map(canonicalResourceName);
  const combined = names.filter((name) => name.endsWith("DIR") && !splitNames.has(name));
  if (combined.length > 1)
    throw new Error("Multiple AGI combined directories; select a game prefix.");
  if (combined.length === 1) return { kind: "v3-combined", prefix: combined[0]!.slice(0, -3) };
  const prefixes = new Set(
    names.flatMap((name) => {
      const match = /^(.+)VOL\.\d+$/.exec(name);
      return match ? [match[1]!] : [];
    }),
  );
  if (prefixes.size > 1) throw new Error("Multiple AGI volume prefixes; select a game prefix.");
  if (prefixes.size === 1) return { kind: "v3-combined", prefix: [...prefixes][0]! };
  return { kind: detectProfile(files).container, prefix: "" };
}

/** The original directory entry and encoded record bytes, including an unreadable header. */
export function indexedResourceBytes(
  files: ReadonlyMap<string, Uint8Array>,
  kind: ResourceKind,
  num: number,
): { readonly entry: Uint8Array; readonly record: Uint8Array | null } {
  const layout = detectContainerFormat(files);
  const combined = layout.kind === "v3-combined" ? files.get(`${layout.prefix}DIR`) : undefined;
  let directory = files.get(DIRECTORY_FILES[kind])!;
  if (combined !== undefined) {
    const section = RESOURCE_KINDS.indexOf(kind);
    const start = combined[section * 2]! | (combined[section * 2 + 1]! << 8);
    const end =
      section === 3
        ? combined.length
        : combined[(section + 1) * 2]! | (combined[(section + 1) * 2 + 1]! << 8);
    directory = combined.subarray(start, end);
  }
  const entry = directory.slice(num * ENTRY_BYTES, (num + 1) * ENTRY_BYTES);
  const volume = files.get(`${layout.prefix}VOL.${entry[0]! >> 4}`);
  if (volume === undefined) return { entry, record: null };
  const offset = ((entry[0]! & 15) << 16) | (entry[1]! << 8) | entry[2]!;
  const headerBytes = layout.kind === "v3-combined" ? 7 : RECORD_HEADER_BYTES;
  if (offset + headerBytes > volume.length) return { entry, record: volume.slice(offset) };
  const sizeOffset = offset + (layout.kind === "v3-combined" ? 5 : 3);
  const length = volume[sizeOffset]! | (volume[sizeOffset + 1]! << 8);
  return { entry, record: volume.slice(offset, offset + headerBytes + length) };
}

function volumeFileName(n: number, prefix = ""): string {
  return `${prefix}VOL.${n}`;
}

function expandDictionary(stored: Uint8Array, length: number): Uint8Array {
  const output = new Uint8Array(length);
  // An entry is the text of one code and the byte after it, so it already stands in the output.
  const starts = new Uint32Array(0x800);
  const sizes = new Uint32Array(0x800);
  let at = 0;
  let bits = 0;
  let held = 0;
  let width = 9;
  let next = 0x102;
  let written = 0;
  /** Where the previous code's text starts; -1 after a reset. */
  let previous = -1;
  let initialized = false;
  for (;;) {
    while (held < width) {
      if (at === stored.length) throw new Error("Truncated dictionary stream.");
      bits |= stored[at++]! << held;
      held += 8;
    }
    const code = bits & ((1 << width) - 1);
    bits >>>= width;
    held -= width;
    if (!initialized && code !== 0x100) throw new Error("Dictionary stream must start with reset.");
    if (code === 0x100) {
      initialized = true;
      next = 0x102;
      width = 9;
      previous = -1;
      continue;
    }
    if (code === 0x101) break;
    let from = previous;
    let size = 1;
    if (code >= 0x100) {
      if (code < next) {
        from = starts[code]!;
        size = sizes[code]!;
      } else if (code === next && previous >= 0) size = written - previous + 1;
      else throw new Error(`Invalid dictionary code ${code}.`);
    }
    if (written + size > length) throw new Error("Dictionary expansion exceeds declared length.");
    if (previous >= 0) {
      starts[next] = previous;
      sizes[next] = written - previous + 1;
      next++;
      if (next === 0x200 || next === 0x400) width++;
    }
    previous = written;
    if (code < 0x100) output[written++] = code;
    else for (const end = from + size; from < end;) output[written++] = output[from++]!;
  }
  if (written !== length) throw new Error("Dictionary expanded length mismatch.");
  return output;
}

function expandPicture(stored: Uint8Array, length: number): Uint8Array {
  const output = new Uint8Array(length);
  let nibble = 0;
  let written = 0;
  let color = false;
  const read = (): number => {
    if (nibble >= stored.length * 2) throw new Error("Truncated picture nibble stream.");
    const value = (stored[nibble >> 1]! >> (nibble & 1 ? 0 : 4)) & 15;
    nibble++;
    return value;
  };
  for (;;) {
    const value: number = color ? read() : (read() << 4) | read();
    if (written >= length) throw new Error("Picture expansion exceeds declared length.");
    output[written++] = value;
    color = value === 0xf0 || value === 0xf2;
    if (value === 0xff) break;
  }
  if (written !== length) throw new Error("Picture expanded length mismatch.");
  const remaining = stored.length * 2 - nibble;
  if (remaining > 1 || (remaining === 1 && read() !== 0))
    throw new Error("Invalid picture nibble padding.");
  return output;
}

function checkResourceNum(num: number): void {
  if (!Number.isInteger(num) || num < 0) {
    throw new RangeError(`resource number must be a non-negative integer, got ${num}`);
  }
}

class ResourceContainer implements GameContainer {
  readonly #files: Map<string, Uint8Array>;
  readonly #v3: boolean;
  readonly #prefix: string;
  readonly #combinedName: string | null;
  readonly #headerBytes: number;
  readonly #directoryAbsence: DirectoryAbsence;
  readonly #maxVolume: number;

  /** Takes ownership of `files` (already private copies). */
  constructor(files: Map<string, Uint8Array>, options: ContainerOptions = {}) {
    // Resource names normalize once, here: platform ports ship the same
    // containers under lowercase names and the Amiga v3 combined directory as
    // `dirs`, while the rest of the engine sees only LOGDIR/VOL.n/WORDS.TOK/
    // OBJECT spellings. Other files keep their names.
    const owned = new Map<string, Uint8Array>();
    for (const [name, bytes] of files) {
      const canonical = canonicalResourceName(name);
      if (owned.has(canonical)) throw new Error(`Duplicate container file: ${name}`);
      owned.set(canonical, bytes);
    }
    this.#files = owned;
    // The directory absence policy is chosen once, here, through the same
    // detection pipeline the engine uses; the frozen scalar below cannot be
    // reinterpreted by a later edit of the caller's profile object.
    const profile = detectProfile(owned, options.profile);
    this.#directoryAbsence = profile.directoryAbsence;
    const inferred =
      options.kind && options.prefix !== undefined ? options : detectContainerFormat(owned);
    this.#v3 = (options.kind ?? inferred.kind) === "v3-combined";
    this.#prefix = this.#v3 ? (options.prefix ?? inferred.prefix ?? "") : "";
    this.#combinedName = this.#v3 && owned.has(`${this.#prefix}DIR`) ? `${this.#prefix}DIR` : null;
    this.#headerBytes = this.#v3 ? 7 : RECORD_HEADER_BYTES;
    // An entry spelling that can name VOL.15 (exact-fff) may pack there;
    // every nibble-f-absent interpreter tops out at volume 14.
    this.#maxVolume = this.#directoryAbsence === "exact-fff" ? 15 : VOLUME_MAX_NUMBER;
    if (this.#combinedName) this.#sections();
    // Normalize: every family has a directory; at least VOL.0 exists.
    for (const kind of RESOURCE_KINDS) {
      const name = DIRECTORY_FILES[kind];
      if (!this.#combinedName && !owned.has(name)) {
        owned.set(name, new Uint8Array(INITIAL_DIRECTORY_ENTRIES * ENTRY_BYTES).fill(0xff));
      }
    }
    let current = -1;
    for (const name of owned.keys()) {
      const m = name.startsWith(this.#prefix)
        ? /^VOL\.(\d+)$/.exec(name.slice(this.#prefix.length))
        : null;
      if (m) current = Math.max(current, Number(m[1]));
    }
    if (current < 0) {
      owned.set(volumeFileName(0, this.#prefix), new Uint8Array(0));
    }
  }

  get files(): ReadonlyMap<string, Uint8Array> {
    return this.#files;
  }

  putFile(name: "WORDS.TOK" | "OBJECT" | "TESTS.JSON", payload: Uint8Array): void {
    if (name !== "WORDS.TOK" && name !== "OBJECT" && name !== "TESTS.JSON")
      throw new Error("Only auxiliary game metadata can be replaced directly.");
    this.#files.set(name, payload.slice());
  }

  #sections(): Uint8Array[] {
    const directory = this.#files.get(this.#combinedName!)!;
    if (directory.length < 8) throw new Error("Truncated combined directory.");
    const offsets = RESOURCE_KINDS.map((_, i) => directory[i * 2]! | (directory[i * 2 + 1]! << 8));
    offsets.push(directory.length);
    return RESOURCE_KINDS.map((_, i) => {
      if (offsets[i]! < 8 || offsets[i + 1]! < offsets[i]! || offsets[i + 1]! > directory.length)
        throw new Error("Invalid combined directory offsets.");
      return directory.subarray(offsets[i], offsets[i + 1]);
    });
  }

  #directory(kind: ResourceKind): Uint8Array {
    return this.#combinedName
      ? this.#sections()[RESOURCE_KINDS.indexOf(kind)]!
      : this.#files.get(DIRECTORY_FILES[kind])!;
  }

  #readEntry(kind: ResourceKind, num: number): { volume: number; offset: number } | null {
    const dir = this.#directory(kind);
    const p = num * ENTRY_BYTES;
    if (p + ENTRY_BYTES > dir.length) return null;
    const b0 = dir[p]!;
    const volume = b0 >> 4;
    if (
      this.#directoryAbsence === "exact-fff"
        ? b0 === 255 && dir[p + 1] === 255 && dir[p + 2] === 255
        : volume === 15
    )
      return null;
    const offset = ((b0 & 0x0f) << 16) | (dir[p + 1]! << 8) | dir[p + 2]!;
    return { volume, offset };
  }

  hasResource(kind: ResourceKind, num: number): boolean {
    const addressable = Number.isInteger(num) && num >= 0 && num < INITIAL_DIRECTORY_ENTRIES;
    return addressable && this.#readEntry(kind, num) !== null;
  }

  getResource(kind: ResourceKind, num: number): Uint8Array | null {
    checkResourceNum(num);
    if (num >= INITIAL_DIRECTORY_ENTRIES) return null;
    const entry = this.#readEntry(kind, num);
    if (entry === null) return null;
    const { volume, offset } = entry;
    const vol = this.#files.get(volumeFileName(volume, this.#prefix));
    if (vol === undefined) {
      throw new Error(
        `corrupt container: ${DIRECTORY_FILES[kind]}[${num}] points to missing VOL.${volume}`,
      );
    }
    if (offset + this.#headerBytes > vol.length) {
      throw new Error(
        `corrupt container: record header at VOL.${volume}:${offset} is out of bounds`,
      );
    }
    if (vol[offset] !== RECORD_MAGIC_0 || vol[offset + 1] !== RECORD_MAGIC_1) {
      throw new Error(`corrupt container: bad record magic at VOL.${volume}:${offset}`);
    }
    const metadata = vol[offset + 2]!;
    if ((this.#v3 && metadata & 0x80 ? metadata & 15 : metadata) !== volume) {
      throw new Error(
        `corrupt container: record volume byte ${vol[offset + 2]} does not match directory volume ${volume}`,
      );
    }
    const length = vol[offset + 3]! | (vol[offset + 4]! << 8);
    const storedLength = this.#v3 ? vol[offset + 5]! | (vol[offset + 6]! << 8) : length;
    if (offset + this.#headerBytes + storedLength > vol.length) {
      throw new Error(`corrupt container: truncated record at VOL.${volume}:${offset}`);
    }
    const stored = vol.slice(offset + this.#headerBytes, offset + this.#headerBytes + storedLength);
    if (this.#v3 && metadata & 0x80) return expandPicture(stored, length);
    if (storedLength === length) return stored;
    const expanded = expandDictionary(stored, length);
    // A dictionary-compressed logic record stores its message text plain
    // (observed v3 game data; see toggleMessageEncryption). Normalizing it to
    // the encrypted layout of the "Logic payload" section means the logic
    // decoder, the disassembler and the authoring tools see one encoding, and
    // a replacement written by putResource (stored directly, encrypted by the
    // assembler) needs no transform of its own.
    return kind === "logic" ? toggleMessageEncryption(expanded) : expanded;
  }

  putResource(kind: ResourceKind, num: number, payload: Uint8Array): void {
    this.putResources([{ kind, num, payload }]);
  }

  putResources(
    resources: readonly { kind: ResourceKind; num: number; payload: Uint8Array | null }[],
  ): void {
    const byKey = new Map<
      string,
      { kind: ResourceKind; num: number; payload: Uint8Array | null }
    >();
    for (const resource of resources) {
      const { kind, num, payload } = resource;
      if (!RESOURCE_KINDS.includes(kind)) {
        throw new RangeError(`unknown resource kind: ${kind}`);
      }
      checkResourceNum(num);
      if (num >= INITIAL_DIRECTORY_ENTRIES) throw new RangeError("resource number must be 0..255");
      if (payload !== null && !(payload instanceof Uint8Array)) {
        throw new TypeError("resource payload must be a Uint8Array or null");
      }
      if (payload !== null && payload.length > PAYLOAD_MAX_BYTES) {
        throw new RangeError(
          `payload of ${payload.length} bytes exceeds the u16le record length limit of ${PAYLOAD_MAX_BYTES}`,
        );
      }
      // A later entry for the same resource wins, as a later put would.
      byKey.set(`${kind} ${num}`, resource);
    }
    const replacements = [...byKey.values()].filter(
      ({ kind, num, payload }) => payload !== null || this.#readEntry(kind, num) !== null,
    );
    // An absent-only removal must not incidentally compact imported files.
    if (byKey.size > 0 && replacements.length === 0) return;
    this.pack(replacements);
  }

  /**
   * Repack every indexed record with `replacements` applied; a null payload
   * removes the entry. All record bytes are built first; validation failure
   * leaves the live map untouched.
   */
  pack(
    replacements: readonly { kind: ResourceKind; num: number; payload: Uint8Array | null }[] = [],
  ): void {
    const directories = RESOURCE_KINDS.map((kind) => {
      const original = this.#directory(kind);
      const required = Math.max(
        0,
        ...replacements
          .filter((r) => r.kind === kind && r.payload !== null)
          .map((r) => (r.num + 1) * ENTRY_BYTES),
      );
      const bytes = new Uint8Array(Math.max(original.length, required)).fill(0xff);
      bytes.set(original);
      return bytes;
    });
    // Unreadable slots keep their exact entry and indexed bytes. Reserve their
    // volume numbers so packing cannot turn a missing or truncated record into
    // a readable one. Unindexed bytes in those volumes are cleared.
    const reserved = new Map<number, Uint8Array | null>();
    const damaged = new Set<string>();
    for (const kind of RESOURCE_KINDS) {
      const directory = this.#directory(kind);
      for (let num = 0; num < Math.min(256, Math.floor(directory.length / ENTRY_BYTES)); num++) {
        if (replacements.some((r) => r.kind === kind && r.num === num)) continue;
        const entry = this.#readEntry(kind, num);
        if (entry === null) continue;
        try {
          this.getResource(kind, num);
        } catch {
          damaged.add(`${kind}:${num}`);
          const source = this.#files.get(volumeFileName(entry.volume, this.#prefix));
          if (source === undefined) {
            reserved.set(entry.volume, null);
            continue;
          }
          let bytes = reserved.get(entry.volume);
          if (bytes == null) {
            bytes = new Uint8Array(source.length);
            reserved.set(entry.volume, bytes);
          }
          const record = indexedResourceBytes(this.#files, kind, num).record!;
          if (record.length > 0) bytes.set(record, entry.offset);
        }
      }
    }
    const volumes: Uint8Array[][] = [];
    const lengths: number[] = [];
    const aliases = new Map<string, { volume: number; offset: number }>();
    let volume = 0;
    while (reserved.has(volume)) volume++;
    if (volume <= this.#maxVolume) {
      volumes[volume] = [];
      lengths[volume] = 0;
    }
    for (let k = 0; k < RESOURCE_KINDS.length; k++) {
      const kind = RESOURCE_KINDS[k]!;
      const directory = directories[k]!;
      for (let num = 0; num < Math.min(256, Math.floor(directory.length / ENTRY_BYTES)); num++) {
        const replacement = replacements.find((r) => r.kind === kind && r.num === num);
        const patch = replacement === undefined ? undefined : replacement.payload;
        if (patch === null) {
          // Deletion writes the canonical absent entry and packs no record;
          // a shared record survives through its remaining entries.
          directory.fill(0xff, num * ENTRY_BYTES, num * ENTRY_BYTES + ENTRY_BYTES);
          continue;
        }
        const entry = this.#readEntry(kind, num);
        if (patch === undefined && (!entry || damaged.has(`${kind}:${num}`))) continue;
        const key = entry && patch === undefined ? `${entry.volume}:${entry.offset}` : null;
        let destination = key ? aliases.get(key) : undefined;
        if (!destination) {
          let record: Uint8Array;
          if (patch !== undefined) {
            const payload = patch;
            record = new Uint8Array(this.#headerBytes + payload.length);
            record.set([
              RECORD_MAGIC_0,
              RECORD_MAGIC_1,
              0,
              payload.length & 255,
              payload.length >>> 8,
            ]);
            if (this.#v3) record.set([payload.length & 255, payload.length >>> 8], 5);
            record.set(payload, this.#headerBytes);
          } else {
            const source = this.#files.get(volumeFileName(entry!.volume, this.#prefix))!;
            const at = entry!.offset;
            const sizeOffset = at + (this.#v3 ? 5 : 3);
            const storedLength = source[sizeOffset]! | (source[sizeOffset + 1]! << 8);
            record = source.slice(at, at + this.#headerBytes + storedLength);
          }
          if (volume > this.#maxVolume)
            throw new Error(`container is full: volume number would exceed ${this.#maxVolume}`);
          if (lengths[volume]! + record.length > VOLUME_MAX_BYTES) {
            volume++;
            while (reserved.has(volume)) volume++;
            if (volume > this.#maxVolume)
              throw new Error(`container is full: volume number would exceed ${this.#maxVolume}`);
            volumes[volume] = [];
            lengths[volume] = 0;
          }
          destination = { volume, offset: lengths[volume]! };
          // Preserve picture-compression metadata, changing only the volume nibble.
          record[2] = this.#v3 && record[2]! & 0x80 ? (record[2]! & 0xf0) | volume : volume;
          volumes[volume]!.push(record);
          lengths[volume]! += record.length;
          if (key) aliases.set(key, destination);
        }
        const p = num * ENTRY_BYTES;
        directory[p] = (destination.volume << 4) | (destination.offset >> 16);
        directory[p + 1] = (destination.offset >> 8) & 255;
        directory[p + 2] = destination.offset & 255;
      }
    }

    const updated = new Map<string, Uint8Array>();
    if (this.#combinedName) {
      const size = 8 + directories.reduce((total, bytes) => total + bytes.length, 0);
      if (size > 0xffff) throw new Error("Combined directory exceeds its offset limit.");
      const combined = new Uint8Array(size);
      let cursor = 8;
      for (let i = 0; i < directories.length; i++) {
        combined[i * 2] = cursor & 255;
        combined[i * 2 + 1] = cursor >> 8;
        combined.set(directories[i]!, cursor);
        cursor += directories[i]!.length;
      }
      updated.set(this.#combinedName, combined);
    } else {
      RESOURCE_KINDS.forEach((kind, i) => updated.set(DIRECTORY_FILES[kind], directories[i]!));
    }
    for (const [number, bytes] of reserved) {
      if (bytes !== null) updated.set(volumeFileName(number, this.#prefix), bytes);
    }
    for (let i = 0; i < volumes.length; i++) {
      if (volumes[i] === undefined) continue;
      const bytes = new Uint8Array(lengths[i]!);
      let cursor = 0;
      for (const record of volumes[i]!) {
        bytes.set(record, cursor);
        cursor += record.length;
      }
      updated.set(volumeFileName(i, this.#prefix), bytes);
    }
    for (const name of this.#files.keys()) {
      if (name.startsWith(this.#prefix) && /^VOL\.\d+$/.test(name.slice(this.#prefix.length))) {
        this.#files.delete(name);
      }
    }
    for (const [name, bytes] of updated) this.#files.set(name, bytes);
  }
}

/** A fresh, empty v2 split container: four absent-filled directories and an empty VOL.0. */
export function createContainer(): GameContainer {
  const files = new Map<string, Uint8Array>();
  for (const kind of RESOURCE_KINDS) {
    files.set(
      DIRECTORY_FILES[kind],
      new Uint8Array(INITIAL_DIRECTORY_ENTRIES * ENTRY_BYTES).fill(0xff),
    );
  }
  files.set(volumeFileName(0), new Uint8Array(0));
  return new ResourceContainer(files);
}

/**
 * Wrap existing container files (e.g. a persisted or externally patched game).
 * The map and every byte array are copied, so later writes never alias the
 * caller's image.
 */
export function openContainer(
  files: ReadonlyMap<string, Uint8Array>,
  options: ContainerOptions = {},
): GameContainer {
  const copy = new Map<string, Uint8Array>();
  // new Uint8Array, not .slice(): Buffer.prototype.slice returns a view, so a
  // Node Buffer input would alias the caller's storage despite this contract.
  for (const [name, bytes] of files) copy.set(name, new Uint8Array(bytes));
  return new ResourceContainer(copy, options);
}

/** Convenience: build a container from a partial map of kind -> (num -> payload). */
export function containerFromResources(
  resources: Partial<Readonly<Record<ResourceKind, ReadonlyMap<number, Uint8Array>>>>,
): GameContainer {
  const container = createContainer();
  for (const kind of RESOURCE_KINDS) {
    const byNum = resources[kind];
    if (!byNum) continue;
    for (const [num, payload] of byNum) container.putResource(kind, num, payload);
  }
  return container;
}

/**
 * Every resource of one kind, by number, for code that walks a whole game. An indexed slot whose
 * record cannot be read carries no resource: original releases ship such entries
 * (docs/testing.md, "Fixture notes"), and the interpreter reads a record only when a logic loads
 * it. Code that is asked for one resource calls `getResource`, which says what is wrong.
 */
export function readableResources(
  container: GameContainer,
  kind: ResourceKind,
): Map<number, Uint8Array> {
  const resources = new Map<number, Uint8Array>();
  for (let num = 0; num < INITIAL_DIRECTORY_ENTRIES; num++) {
    try {
      const payload = container.getResource(kind, num);
      if (payload) resources.set(num, payload);
    } catch {
      continue;
    }
  }
  return resources;
}

/**
 * Return an independent packed image of the currently indexed resources.
 * Valid records retain their encoding; damaged records keep their directory
 * entries and indexed bytes, so loading them still reports the same corruption.
 * Auxiliary files are copied unchanged. No reachability-based pruning is applied.
 */
export function compactContainer(
  files: ReadonlyMap<string, Uint8Array>,
  options: ContainerOptions = {},
): Map<string, Uint8Array> {
  const copy = new Map([...files].map(([name, bytes]) => [name, new Uint8Array(bytes)]));
  const container = new ResourceContainer(copy, options);
  container.pack();
  return new Map(container.files);
}
