/**
 * AGI view-resource decoder and cel composition.
 *
 * Decodes expanded view payloads into loops of cels per Peter Kelly's agi-re
 * behavioral specification, "View Resources and Cel Drawing": the payload header with
 * per-loop offsets, RLE row chunks with color-nibble/run-length encoding,
 * per-cel orientation mirroring as mutable loaded-resource state, baseline
 * placement, and priority/control-surface composition with downward
 * control-color scanning.
 */

import { SCREEN_HEIGHT, SCREEN_WIDTH, type PictureSurface } from "../types.ts";
import { DEFAULT_V2_PROFILE, type AgiProfile } from "../runtime/profile.ts";

export interface ViewCel {
  /** Width in logical pixels. */
  readonly width: number;
  /** Height in logical pixels. */
  readonly height: number;
  /** Transparent color, 0..15 (low nibble of the cel control byte). */
  readonly transparentColor: number;
  /**
   * True when the current pixels are mirrored relative to the file row stream.
   */
  mirrored: boolean;
  /**
   * Decoded visual-nibble bitmap of the cel as drawn by this loop, row-major,
   * width*height bytes, 0..15. Transparent cells hold `transparentColor`;
   * mirroring is already applied. A parsed VIEW decodes it on first read, and
   * loops that show the same stored cel alike share it, so never write to it.
   * After a selection, read it from the cel again: an array read before shows
   * the earlier facing until then.
   */
  readonly pixels: Uint8Array;
}

interface ViewLoop {
  readonly cels: ViewCel[];
}

export interface BuildCelInput {
  /** Width in logical pixels (1..SCREEN_WIDTH). */
  readonly width: number;
  /** Height in logical pixels (1..168). */
  readonly height: number;
  /** Transparent color index (0..15). Defaults to 0 if omitted or null. */
  readonly transparentColor?: number | null | undefined;
  /**
   * Row-major visual pixels (0..15), length must equal width * height.
   */
  readonly pixels: Uint8Array | readonly number[];
  /**
   * Request the native mirrorable bit where this loop has a stable orientation.
   */
  readonly mirror?: boolean | null | undefined;
}

export interface BuildLoopInput {
  /**
   * Cels belonging to this loop.
   * With mirrorLoop and no cels, the builder reverses that loop's displayed cels.
   */
  readonly cels?: readonly BuildCelInput[] | null | undefined;
  /**
   * With no cels, mirror a preceding loop's displayed art (0-based index).
   * The builder shares a native block when stable under the target profile;
   * otherwise it writes independent reversed cels.
   */
  readonly mirrorLoop?: number | null | undefined;
}

export interface BuildViewInput {
  readonly loops: readonly BuildLoopInput[];
  /** Optional description string (null-terminated text). */
  readonly description?: string | null | undefined;
}

export interface AgiView {
  readonly loops: ViewLoop[];
  readonly description?: string;
}

/** Native VIEW capabilities shared by readers, authoring and previews. */
export type ViewCapabilities = Pick<AgiProfile, "packedViewLoopHeader" | "celMirrorLoopMask">;

function validateCelInput(cel: BuildCelInput): void {
  const { width, height, pixels } = cel;
  const transColor = typeof cel.transparentColor === "number" ? cel.transparentColor : 0;
  if (!Number.isInteger(width) || width < 1 || width > SCREEN_WIDTH) {
    throw new RangeError(`cel width must be between 1 and ${SCREEN_WIDTH} (got ${width})`);
  }
  if (!Number.isInteger(height) || height < 1 || height > 168) {
    throw new RangeError(`cel height must be between 1 and 168 (got ${height})`);
  }
  if (!Number.isInteger(transColor) || transColor < 0 || transColor > 15) {
    throw new RangeError(`transparentColor must be 0..15 (got ${transColor})`);
  }
  if (pixels.length !== width * height) {
    throw new RangeError(
      `cel pixels length ${pixels.length} does not match width ${width} * height ${height} = ${width * height}`,
    );
  }
  // Every pixel, before encoding: the row scan below stops at the last
  // opaque pixel, and the encoder packs colours into a nibble.
  for (let index = 0; index < pixels.length; index++) {
    const color = pixels[index]!;
    if (!Number.isInteger(color) || color < 0 || color > 15)
      throw new RangeError(
        `pixel at row ${Math.floor(index / width)}, col ${index % width} has invalid color ${color}`,
      );
  }
}

/** Compile displayed art, materializing mirrors the native profile cannot share stably. */
export function buildView(
  input: BuildViewInput,
  profile: ViewCapabilities = DEFAULT_V2_PROFILE,
): Uint8Array {
  if (input.loops.length < 1 || input.loops.length > 255)
    throw new RangeError(`view must have between 1 and 255 loops (got ${input.loops.length})`);
  const loops: BuildLoopInput[] = [];
  const displayed: (readonly BuildCelInput[])[] = [];
  const shared = new Set<number>();
  const limit = profile.packedViewLoopHeader ? 3 : profile.celMirrorLoopMask;
  for (const [index, loop] of input.loops.entries()) {
    if (loop.cels?.length) {
      // A mirror flag on an independent high-index cel must not cause the
      // native truncated orientation to toggle at every blit (F-VIEWS-01).
      const cels = loop.cels.map((cel) => {
        // Validate geometry before any reversal loop or pixel allocation.
        validateCelInput(cel);
        return {
          ...cel,
          mirror: index <= limit && profile.celMirrorLoopMask !== 0 && cel.mirror === true,
        };
      });
      displayed.push(cels);
      loops.push({ cels });
      continue;
    }
    const source = loop.mirrorLoop;
    if (typeof source !== "number" || !Number.isInteger(source) || source < 0 || source >= index)
      throw new RangeError(`loop ${index} mirrorLoop must reference a preceding loop`);
    const cels = displayed[source]!.map((cel) => {
      const pixels = new Uint8Array(cel.pixels);
      for (let row = 0; row < cel.height; row++)
        pixels.subarray(row * cel.width, (row + 1) * cel.width).reverse();
      return { ...cel, pixels, mirror: false };
    });
    displayed.push(cels);
    // Native orientation is mutable: three distinct aliases toggle on every
    // change, rather than each keeping a fixed facing (docs/fidelity.md,
    // F-VIEWS-01). One source/alias pair is stable inside the mask range.
    if (
      profile.celMirrorLoopMask !== 0 &&
      index <= limit &&
      source <= limit &&
      !shared.has(source) &&
      loops[source]!.cels?.length
    ) {
      loops.push({ mirrorLoop: source });
      shared.add(source);
      shared.add(index);
    } else loops.push({ cels });
  }
  return encodeViewBlocks({ ...input, loops }, profile);
}

/**
 * Encode physical native blocks: pixels are stored rows and mirrorLoop shares
 * an offset verbatim. Metadata-preserving codecs use this before restoring
 * native headers; authoring intent goes through buildView instead.
 */
export function encodeViewBlocks(
  input: BuildViewInput,
  profile: ViewCapabilities = DEFAULT_V2_PROFILE,
): Uint8Array {
  const packed = profile.packedViewLoopHeader;
  const loopCount = input.loops.length;
  if (loopCount < 1 || loopCount > 255) {
    throw new RangeError(`view must have between 1 and 255 loops (got ${loopCount})`);
  }

  // Determine which loops are mirrored by any subsequent loop.
  const isMirroredLoop = new Set<number>();
  for (let i = 0; i < loopCount; i++) {
    const loop = input.loops[i]!;
    const hasCels = Array.isArray(loop.cels) && loop.cels.length > 0;
    const hasMirror = typeof loop.mirrorLoop === "number";

    if (hasMirror && !hasCels) {
      if (loop.mirrorLoop! < 0 || loop.mirrorLoop! >= i) {
        throw new RangeError(
          `loop ${i} mirrorLoop ${loop.mirrorLoop} must reference a preceding loop (0..${i - 1})`,
        );
      }
      isMirroredLoop.add(loop.mirrorLoop!);
    } else {
      if (!hasCels) {
        throw new RangeError(`loop ${i} must have at least 1 cel or specify mirrorLoop`);
      }
      const maxCels = packed ? 15 : 255;
      if (loop.cels!.length > maxCels) {
        throw new RangeError(`loop ${i} exceeds ${maxCels} cels`);
      }
    }
  }

  const headerAndTableSize = 5 + loopCount * 2;
  const loopOffsets: number[] = new Array(loopCount).fill(0);
  const loopBytesList: Uint8Array[] = [];
  const loopStartOffsets = new Map<number, number>();
  let currentOffset = headerAndTableSize;

  for (let loopIndex = 0; loopIndex < loopCount; loopIndex++) {
    const loop = input.loops[loopIndex]!;
    const hasCels = Array.isArray(loop.cels) && loop.cels.length > 0;
    const hasMirror = typeof loop.mirrorLoop === "number";

    if (hasMirror && !hasCels) {
      const targetOffset = loopStartOffsets.get(loop.mirrorLoop!);
      if (targetOffset === undefined) {
        throw new RangeError(`loop ${loopIndex} references unencoded loop ${loop.mirrorLoop}`);
      }
      loopOffsets[loopIndex] = targetOffset;
      continue;
    }

    const cels = loop.cels!;
    const celCount = cels.length;
    const forceMirror = isMirroredLoop.has(loopIndex);
    const packedMirror = packed && (forceMirror || cels.some((cel) => cel.mirror));

    const encodedCels: Uint8Array[] = [];
    for (let celIndex = 0; celIndex < celCount; celIndex++) {
      const cel = cels[celIndex]!;
      validateCelInput(cel);
      const { width, height, transparentColor, mirror, pixels } = cel;
      const transColor = typeof transparentColor === "number" ? transparentColor : 0;
      const mirrorBit = Boolean(mirror);

      const mirrorable = mirrorBit || forceMirror;
      const control = packed
        ? transColor & 0x0f
        : (mirrorable ? 0x80 : 0) | ((loopIndex & 7) << 4) | (transColor & 0x0f);

      const celChunks: number[] = [width, height, control];
      for (let row = 0; row < height; row++) {
        const rowStart = row * width;
        let lastNonTrans = -1;
        for (let x = width - 1; x >= 0; x--) {
          const color = pixels[rowStart + x]!;
          if (color !== transColor) {
            lastNonTrans = x;
            break;
          }
        }

        if (lastNonTrans === -1) {
          celChunks.push(0x00);
        } else {
          const end = lastNonTrans + 1;
          let x = 0;
          while (x < end) {
            const color = pixels[rowStart + x]!;
            let runLen = 1;
            while (x + runLen < end && pixels[rowStart + x + runLen] === color) {
              runLen++;
            }
            x += runLen;
            while (runLen > 15) {
              celChunks.push((color << 4) | 15);
              runLen -= 15;
            }
            celChunks.push((color << 4) | runLen);
          }
          celChunks.push(0x00);
        }
      }

      encodedCels.push(new Uint8Array(celChunks));
    }

    const loopHeaderSize = 1 + celCount * 2;
    let loopTotalSize = loopHeaderSize;
    for (const ec of encodedCels) {
      loopTotalSize += ec.length;
    }

    const loopBytes = new Uint8Array(loopTotalSize);
    loopBytes[0] = celCount | (packedMirror ? 0xc0 | ((loopIndex & 3) << 4) : 0);

    let celRelativeOffset = loopHeaderSize;
    for (let c = 0; c < celCount; c++) {
      loopBytes[1 + c * 2] = celRelativeOffset & 0xff;
      loopBytes[1 + c * 2 + 1] = (celRelativeOffset >>> 8) & 0xff;
      loopBytes.set(encodedCels[c]!, celRelativeOffset);
      celRelativeOffset += encodedCels[c]!.length;
    }

    loopOffsets[loopIndex] = currentOffset;
    loopStartOffsets.set(loopIndex, currentOffset);
    loopBytesList.push(loopBytes);
    currentOffset += loopTotalSize;
  }

  let descBytes: Uint8Array | null = null;
  let descOffset = 0;
  if (
    input.description !== undefined &&
    input.description !== null &&
    input.description.length > 0
  ) {
    descBytes = new Uint8Array(input.description.length + 1);
    for (let i = 0; i < input.description.length; i++) {
      const byte = input.description.charCodeAt(i);
      if (byte === 0) throw new RangeError("view description cannot contain a zero byte");
      if (byte > 255) throw new RangeError("view description characters must fit one byte");
      descBytes[i] = byte;
    }
    descOffset = currentOffset;
    currentOffset += descBytes.length;
  }

  if (currentOffset > 65535) {
    throw new RangeError(`view payload exceeds 65535 bytes (got ${currentOffset})`);
  }

  const payload = new Uint8Array(currentOffset);
  payload[0] = 0;
  payload[1] = 0;
  payload[2] = loopCount;
  payload[3] = descOffset & 0xff;
  payload[4] = (descOffset >>> 8) & 0xff;

  for (let i = 0; i < loopCount; i++) {
    const off = loopOffsets[i]!;
    payload[5 + i * 2] = off & 0xff;
    payload[5 + i * 2 + 1] = (off >>> 8) & 0xff;
  }

  let writeOffset = headerAndTableSize;
  for (const lb of loopBytesList) {
    payload.set(lb, writeOffset);
    writeOffset += lb.length;
  }

  if (descBytes) {
    payload.set(descBytes, descOffset);
  }

  return payload;
}

function u16le(payload: Uint8Array, offset: number): number {
  return payload[offset]! | (payload[offset + 1]! << 8);
}

interface LoadedCel {
  /** Payload offset of the cel header: which stored cel this is. */
  start: number;
  cel: ViewCel;
  orientation: number;
  mirrorable: boolean;
}

interface LoadedLoop {
  cels: LoadedCel[];
  orientation: number;
  mutable: boolean;
  mirrorable: boolean;
}

interface LoadedView {
  loops: LoadedLoop[];
  packed: boolean;
  celMask: 0 | 3 | 7;
}

// Loaded orientations belong to this decoded resource, never to container
// bytes. Aliased offsets share state; loading the resource again resets it.
const loadedViews = new WeakMap<AgiView, LoadedView>();

/**
 * Whether selecting a cel through loop `index` flips its rows (F-VIEWS-01).
 * Packed loops carry the orientation in their header, other cels in their own.
 */
function flipsWhenSelected(
  packed: boolean,
  loop: LoadedLoop,
  cel: LoadedCel,
  index: number,
): boolean {
  return packed
    ? loop.mutable && loop.mirrorable && loop.orientation !== index
    : cel.mirrorable && cel.orientation !== index;
}

/**
 * Validate a view and provide initially selected cel previews.
 * Runtime users select packed loops on binding and call celForBlitting to draw:
 * selecting three aliases in sequence cannot be represented by static images.
 *
 * Every row stream is checked here, and pixels are decoded when first read:
 * a few hundred bytes can name one large cel from thousands of loop slots.
 */
export function parseView(
  payload: Uint8Array,
  profile: ViewCapabilities = DEFAULT_V2_PROFILE,
): AgiView {
  if (payload.length < 5) {
    throw new RangeError("view payload shorter than the 5-byte header");
  }
  const loopCount = payload[2]!;
  if (5 + loopCount * 2 > payload.length) {
    throw new RangeError("loop offset table extends past the payload");
  }
  // Later decoding reads the bytes that were checked, whatever the caller does next.
  payload = new Uint8Array(payload);
  const packed = profile.packedViewLoopHeader;
  const celMask = profile.celMirrorLoopMask;
  const celsByOffset = new Map<number, LoadedCel>();
  const loopsByOffset = new Map<number, LoadedLoop>();
  const loaded: LoadedView = { loops: [], packed, celMask };
  const loops: ViewLoop[] = [];
  // Previews by stored cel, one map per facing.
  const previews = { asStored: new Map<number, ViewCel>(), flipped: new Map<number, ViewCel>() };
  for (let loopIndex = 0; loopIndex < loopCount; loopIndex++) {
    const loopStart = u16le(payload, 5 + loopIndex * 2);
    if (loopStart + 1 > payload.length) {
      throw new RangeError(`loop ${loopIndex} header outside the payload`);
    }
    const header = payload[loopStart]!;
    const celCount = packed ? header & 0x0f : header;
    if (loopStart + 1 + celCount * 2 > payload.length) {
      throw new RangeError(`loop ${loopIndex} cel offset table outside the payload`);
    }
    let loop = loopsByOffset.get(loopStart);
    if (!loop) {
      loop = {
        cels: [],
        orientation: (header & 0x30) >>> 4,
        mutable: packed && (header & 0x80) !== 0,
        mirrorable: packed && (header & 0x40) !== 0,
      };
      for (let celIndex = 0; celIndex < celCount; celIndex++) {
        const celStart = loopStart + u16le(payload, loopStart + 1 + celIndex * 2);
        let cel = celsByOffset.get(celStart);
        if (!cel) {
          cel = loadCel(payload, celStart, celMask);
          celsByOffset.set(celStart, cel);
        }
        loop.cels.push(cel);
      }
      loopsByOffset.set(loopStart, loop);
    }
    loaded.loops.push(loop);
    // Preview each loop from the file's initial state, by the rule selection
    // uses at runtime. Previews never share pixels with the loaded cels, whose
    // orientation changes as they are drawn (F-VIEWS-01).
    const cels = loop.cels.map((cel) => {
      const mirrored = flipsWhenSelected(packed, loop, cel, loopIndex);
      const facing = mirrored ? previews.flipped : previews.asStored;
      let preview = facing.get(cel.start);
      if (!preview) {
        preview = storedCel(payload, cel.start, mirrored);
        facing.set(cel.start, preview);
      }
      return preview;
    });
    loops.push({ cels });
  }

  const descOffset = u16le(payload, 3);
  let description: string | undefined;
  if (descOffset > 0 && descOffset < payload.length) {
    description = "";
    for (let pos = descOffset; pos < payload.length && payload[pos] !== 0; pos++) {
      description += String.fromCharCode(payload[pos]!);
    }
  }
  const view: AgiView = description !== undefined ? { loops, description } : { loops };
  loadedViews.set(view, loaded);
  return view;
}

/**
 * Packed orientation state in a host recording (docs/fidelity.md F-VIEWS-01).
 * Loop headers carry orientation (`o`) and mirrorability (`m`). Cel parity is
 * separate: distinct headers may share only some of their loaded cels.
 */
export interface PackedViewState {
  loops: { o: number; m: boolean }[];
  /** Mirror parity in first-seen loop/cel order, once per unique loaded cel. */
  cels: boolean[];
}

/**
 * The packed view's loaded orientation state, or null for a
 * view without packed loop headers, whose cels orient at every blit.
 */
export function captureViewState(view: AgiView): PackedViewState | null {
  const loaded = loadedViews.get(view);
  if (!loaded?.packed) return null;
  const seenCels = new Set<ViewCel>();
  const cels: boolean[] = [];
  const loops = loaded.loops.map((loop) => {
    for (const { cel } of loop.cels) {
      if (seenCels.has(cel)) continue;
      seenCels.add(cel);
      cels.push(cel.mirrored);
    }
    return { o: loop.orientation, m: loop.mirrorable };
  });
  return { loops, cels };
}

/**
 * Put a recorded packed orientation state back on a freshly parsed view.
 * Aliased loops share one loaded loop and shared cels mirror once.
 */
export function restoreViewState(view: AgiView, state: PackedViewState): void {
  const loaded = loadedViews.get(view);
  if (!loaded?.packed) return;
  const seenLoops = new Set<LoadedLoop>();
  const seenCels = new Set<ViewCel>();
  let celIndex = 0;
  loaded.loops.forEach((loop, index) => {
    const recorded = state.loops[index];
    if (!recorded || seenLoops.has(loop)) return;
    seenLoops.add(loop);
    loop.orientation = recorded.o;
    loop.mirrorable = recorded.m;
    for (const { cel } of loop.cels) {
      if (seenCels.has(cel)) continue;
      seenCels.add(cel);
      if (cel.mirrored !== state.cels[celIndex++]) mirrorCel(cel);
    }
  });
}

/** Read the current shared row image without triggering an orientation change. */
export function readViewCel(view: AgiView, loop: number, cel: number): ViewCel | undefined {
  const loaded = loadedViews.get(view);
  return loaded ? loaded.loops[loop]?.cels[cel]?.cel : view.loops[loop]?.cels[cel];
}

/**
 * Select a cel, applying the profile's mutable orientation contract. Returned
 * pixels remain shared: a later selection through an alias can mirror them.
 */
export function selectViewCel(
  view: AgiView,
  loopIndex: number,
  celIndex: number,
): ViewCel | undefined {
  const loaded = loadedViews.get(view);
  if (!loaded) return view.loops[loopIndex]?.cels[celIndex];
  const loop = loaded.loops[loopIndex];
  const state = loop?.cels[celIndex];
  if (!loop || !state) return undefined;
  const flips = flipsWhenSelected(loaded.packed, loop, state, loopIndex);
  if (loaded.packed) {
    if (flips) for (const { cel } of loop.cels) mirrorCel(cel);
    if (loop.mutable && loop.orientation !== loopIndex) {
      // The writeback is a byte store of (header & 0xCF) | (loop<<4) with the
      // loop operand UNMASKED: the equal-test above compares the full index,
      // bits 0x30 read back as the orientation, and an index ≥ 4 also sets
      // bit 0x40 — selecting loop 4 on an initially non-mirrorable loop
      // (0x82 → 0xC2) makes the NEXT selection mirror (docs/fidelity.md
      // "Early PC family", F-VIEWS-01).
      const writeback = (loopIndex << 4) & 0xff;
      loop.orientation = (writeback & 0x30) >>> 4;
      loop.mirrorable = loop.mirrorable || (writeback & 0x40) !== 0;
    }
  } else if (flips) {
    mirrorCel(state.cel);
    state.orientation = loopIndex & loaded.celMask;
  }
  return state.cel;
}

/**
 * The native cel at the actual blit boundary. Nonpacked MirrorCell belongs
 * here, while packed 2.230 keeps SetLoop's selection-time orientation
 * (docs/fidelity.md, F-VIEWS-01). Consume shared pixels before the next blit.
 */
export function celForBlitting(view: AgiView, loop: number, cel: number): ViewCel | undefined {
  return loadedViews.get(view)?.packed
    ? readViewCel(view, loop, cel)
    : selectViewCel(view, loop, cel);
}

/** Turn a loaded cel; its shared rows follow at the next read of `pixels`. */
function mirrorCel(cel: ViewCel): void {
  cel.mirrored = !cel.mirrored;
}

/** Check a cel's header and row stream, and load it in its stored orientation. */
function loadCel(payload: Uint8Array, celStart: number, celMask: 0 | 3 | 7): LoadedCel {
  if (celStart + 3 > payload.length) {
    throw new RangeError("cel header outside the payload");
  }
  const height = payload[celStart + 1]!;
  const control = payload[celStart + 2]!;
  let pos = celStart + 3;
  for (let row = 0; row < height; row++) {
    const terminator = payload.indexOf(0, pos);
    if (terminator < 0) throw new RangeError(`cel row ${row} has no zero terminator`);
    pos = terminator + 1;
  }
  return {
    start: celStart,
    cel: storedCel(payload, celStart, false),
    orientation: (control >>> 4) & celMask,
    mirrorable: celMask !== 0 && (control & 0x80) !== 0,
  };
}

/** A checked cel of the payload, decoded when its pixels are first read. */
function storedCel(payload: Uint8Array, celStart: number, mirrored: boolean): ViewCel {
  const width = payload[celStart]!;
  const height = payload[celStart + 1]!;
  const transparentColor = payload[celStart + 2]! & 0x0f;
  let pixels: Uint8Array | undefined;
  let flipped = false;
  return {
    width,
    height,
    transparentColor,
    mirrored,
    get pixels() {
      pixels ??= decodeRows(payload, celStart + 3, width, height, transparentColor);
      if (flipped !== this.mirrored) {
        flipped = this.mirrored;
        // For valid row streams, reversing the decoded width is pixel-equivalent to
        // the spec's run reversal, including explicit/implicit transparent padding.
        for (let start = 0; start < pixels.length; start += width)
          pixels.subarray(start, start + width).reverse();
      }
      return pixels;
    },
  };
}

function decodeRows(
  payload: Uint8Array,
  pos: number,
  width: number,
  height: number,
  transparentColor: number,
): Uint8Array {
  const pixels = new Uint8Array(width * height).fill(transparentColor);
  for (let row = 0; row < height; row++) {
    let x = 0;
    for (let run = payload[pos++]!; run !== 0; run = payload[pos++]!) {
      const color = run >>> 4;
      const length = run & 0x0f;
      if (color !== transparentColor) {
        for (let i = 0; i < length && x + i < width; i++) {
          pixels[row * width + x + i] = color;
        }
      }
      x += length;
    }
  }
  return pixels;
}

export interface DrawCelOptions {
  /** Drawing object's priority, 0..15. Defaults to 15 (preview semantics). */
  priority?: number;
  /** Whether to clip negative-top and right-edge rows/columns in place and mask priority to 4 bits (F-VIEWS-05, F-VIEWS-07). */
  clipInPlaceAndMaskPriority?: boolean;
  /**
   * Comparison priority when the downward control-pixel scan finds no value
   * above 2: 4 on Amiga and IIgs; omitted (null) for the PC rule, which keeps
   * row 167's control value, or 0 on row 167 itself (F-VIEWS-07).
   */
  controlScanFallbackPriority?: number | null;
  /** Observe pixels that survive transparency and priority tests (for visibility bookkeeping). */
  onPixel?(index: number): void;
}

/**
 * Draw a cel with its baseline row at `yBaseline` and left edge at `x`,
 * composing into both surface channels.
 *
 * Placement (spec order): top = yBaseline - height + 1; a negative top shifts
 * left X left and the baseline down (a position adjustment, not clipping);
 * a cel extending past the right edge shifts left to fit; destination cells
 * outside the 160x168 surface are skipped. When `clipInPlaceAndMaskPriority`
 * is enabled (verified across all 18 profiles; F-VIEWS-05, F-VIEWS-07),
 * negative-top and right-edge overflow clip in place without shifting `left`,
 * and `priority` is masked to its low nibble.
 *
 * Composition: transparent source pixels never modify the destination. Every
 * other source pixel is tested independently against the priority/control
 * channel: a destination value above 2 is the comparison value; values 0..2
 * scan downward in the same column for the first value above 2 (if none:
 * row 167's control value on PC, `controlScanFallbackPriority` 4 on Amiga/IIgs).
 * The pixel draws when the comparison value is <= the drawing priority p,
 * replacing the visual color. Control values 0..2 survive the paint; other
 * destination priority values become p.
 */
export function drawCel(
  surface: PictureSurface,
  cel: ViewCel,
  x: number,
  yBaseline: number,
  opts?: DrawCelOptions,
): void {
  const clipMask = opts?.clipInPlaceAndMaskPriority ?? false;
  const fallback = opts?.controlScanFallbackPriority ?? null;
  const rawP = opts?.priority ?? 15;
  const p = clipMask ? rawP & 0x0f : rawP;
  forEachPaintedPixel(
    surface,
    cel,
    x,
    yBaseline,
    p,
    (cell, color) => {
      surface.visual[cell] = color;
      // A control pixel keeps its control value under a painted cel; only its
      // colour changes (docs/fidelity.md, "Original cel blit over control pixels").
      if (surface.priority[cell]! > 2) surface.priority[cell] = p;
      opts?.onPixel?.(cell);
    },
    clipMask,
    fallback,
  );
}

/**
 * Visit every destination pixel `drawCel` would paint for this cel at this
 * placement and priority, in row-major order, without painting. The same
 * placement, transparency and priority rules as drawCel apply, so a caller
 * that paints inside `visit` reproduces drawCel exactly.
 */
export function forEachPaintedPixel(
  surface: Pick<PictureSurface, "priority">,
  cel: ViewCel,
  x: number,
  yBaseline: number,
  p: number,
  visit: (cell: number, color: number) => void,
  clipInPlaceAndMaskPriority = false,
  controlScanFallbackPriority: number | null = null,
): void {
  if (clipInPlaceAndMaskPriority) p &= 0x0f;
  const { pixels } = cel;
  let left = x;
  let top = yBaseline - cel.height + 1;
  if (!clipInPlaceAndMaskPriority) {
    if (top < 0) {
      left += top;
      top = 0;
    }
    if (left + cel.width > SCREEN_WIDTH) {
      left = SCREEN_WIDTH - cel.width;
    }
  }
  const firstY = Math.max(0, top);
  const bottom = Math.min(top + cel.height, SCREEN_HEIGHT);
  for (let dy = firstY; dy < bottom; dy++) {
    const rowBase = (dy - top) * cel.width;
    for (let sx = 0; sx < cel.width; sx++) {
      const dx = left + sx;
      if (dx < 0 || dx >= SCREEN_WIDTH) continue;
      const color = pixels[rowBase + sx]!;
      if (color === cel.transparentColor) continue;
      const cell = dy * SCREEN_WIDTH + dx;
      let comparison = surface.priority[cell]!;
      if (comparison <= 2) {
        // PC keeps the last control value it read: row 167's, or 0 when the
        // pixel is on row 167 itself. Amiga and IIgs fall back to a constant.
        comparison =
          controlScanFallbackPriority ??
          (dy === SCREEN_HEIGHT - 1
            ? 0
            : surface.priority[(SCREEN_HEIGHT - 1) * SCREEN_WIDTH + dx]!);
        for (let sy = dy + 1; sy < SCREEN_HEIGHT; sy++) {
          const below = surface.priority[sy * SCREEN_WIDTH + dx]!;
          if (below > 2) {
            comparison = below;
            break;
          }
        }
      }
      if (comparison > p) continue;
      visit(cell, color);
    }
  }
}
