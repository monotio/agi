/**
 * Deterministic manual reference-art -> native AGI VIEW preparation.
 *
 * The caller supplies canonical RGBA8 rasters (decoded, oriented and frozen
 * upstream; this module never touches image decoding) plus an explicit recipe.
 * The recipe pins the palette, mask and sampling algorithms by name and
 * identifies every source by id/incarnation/revision; a stale or unknown
 * recipe is refused rather than silently reinterpreted.
 *
 * Per cel the recipe declares a source-space `region` (the eligible pixels,
 * also the scale numerator), an output canvas size in logical pixels (the
 * scale denominator) and two anchors. The canvas samples the source-space
 * window
 *
 *   W = [W_left, W_left + sw) x [baselineEdgeY - sh, baselineEdgeY)
 *   W_left = sourceAnchor.x - outputAnchorX * sw / ow
 *
 * that is, the chosen baseline edge lands on the canvas bottom edge (the
 * native baseline is row `outputHeight - 1`) and the horizontal source anchor
 * lands on canvas edge `outputAnchorX`. Canvas pixel (ox, oy) samples source
 * pixel
 *
 *   sx = floor(W_left + (ox + 0.5) * sw / ow)
 *   sy = floor(W_top  + (oy + 0.5) * sh / oh)
 *
 * the "nearest-centre-v1" rule, evaluated in exact integer arithmetic. A
 * sample contributes colour only when (sx, sy) lies inside the region;
 * everything else stays transparent padding. With equal region/output sizes
 * and region-aligned anchors this degenerates to a 1:1 crop+translate. No
 * picture/screen aspect transform, auto-trim or bounding-box rescale ever
 * applies: source crop coordinates are source pixels, output dimensions are
 * already logical pixels.
 *
 * Region pixels the window never samples are losses — below the baseline edge
 * (rows >= baselineEdgeY) or outside the canvas on the other three sides.
 * Opaque losses need the matching explicit approval flag and are reported
 * separately from mask losses (alpha/key erasure inside the canvas).
 *
 * Zero platform dependencies; runs in browser, worker and Node.
 */

import type { AgiProfile } from "../runtime/profile.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "../types.ts";
import { mirrorPixels } from "./viewDocument.ts";
import {
  nearestEgaIndex,
  quantizeToEga,
  sheetViewInput,
  type SheetCel,
  type SheetLoopLayout,
} from "./sheet.ts";
import { buildView, parseView, type BuildViewInput } from "./view.ts";

/** The only algorithm this module implements; anything else is refused. */
export const VIEW_PREPARATION_ALGORITHM = "manual-view-preparation-v1";

/** Declared work bounds. Engineering policy, reported in diagnostics. Frozen:
 * this object is admission authority, so callers must not be able to edit it. */
export const PREPARATION_LIMITS = Object.freeze({
  /** Canonical source rasters per call. */
  maxSources: 16,
  /** Pixels per canonical source raster (16 MiP). */
  maxSourcePixels: 16 * 1024 * 1024,
  /** Longest side of a canonical source raster. */
  maxSourceSide: 8192,
  /** Aggregate canonical RGBA bytes across all supplied sources. */
  maxSourceBytes: 128 * 1024 * 1024,
  /** Sum of output canvas pixels over all frames. */
  maxPreparedPixels: 16 * 1024 * 1024,
  /** Sum of region pixels scanned over all frames. */
  maxRegionPixels: 32 * 1024 * 1024,
  /** Native VIEW payload ceiling. */
  maxPayloadBytes: 65535,
  /** Native loop count ceiling (ordinary and packed profiles). */
  maxLoops: 255,
} as const);

/** Identity of one immutable canonical source raster. */
export interface SourceIdentity {
  readonly id: string;
  readonly incarnation: string;
  readonly revision: number;
}

/** A supplied canonical raster: tightly packed unpremultiplied RGBA8. */
export interface SourceRaster {
  readonly identity: SourceIdentity;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
}

/** Positive-integer rectangle with half-open source-pixel edges. */
interface CelRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

type ViewFacing = "right" | "left" | "down" | "up";

interface ViewRecipeMask {
  /** Alpha below this is transparent. Integer 0..255; the agreed default is 128. */
  readonly alphaThreshold: number;
  /** `null` for alpha-only masks, or an explicit key colour. */
  readonly key: null | {
    readonly mode: string;
    readonly rgb: readonly [number, number, number];
  };
}

export interface ViewRecipeCel {
  readonly id: string;
  /** Which declared source this cel reads; matched against the supplied rasters. */
  readonly source: SourceIdentity;
  /** Half-open crop rect in oriented canonical source pixels; never clamped. */
  readonly region: CelRegion;
  /** Output canvas size in logical pixels; also the sampling denominator. */
  readonly outputWidth: number;
  readonly outputHeight: number;
  /** Integer source edges: the anchor column and the edge below the ground row. */
  readonly sourceAnchor: { readonly x: number; readonly baselineEdgeY: number };
  /** Canvas edge the horizontal source anchor lands on, 0..outputWidth. */
  readonly outputAnchorX: number;
  readonly sample: string;
  /** Permit dropping opaque region pixels below `baselineEdgeY`. */
  readonly allowCropBelowBaseline: boolean;
  /** Permit clipping opaque region pixels outside the canvas top/left/right. */
  readonly allowCropOutsideCanvas: boolean;
}

export type ViewRecipeLoop =
  | {
      readonly id: string;
      /** Cel ids in cel order; ids may repeat and may be shared across loops. */
      readonly frameIds: readonly string[];
      readonly facing?: ViewFacing | undefined;
    }
  | {
      readonly id: string;
      /** Earlier loop whose cels this loop shares, displayed mirrored. */
      readonly mirrorOf: string;
      readonly explicitlyApproved: boolean;
      readonly facing?: ViewFacing | undefined;
    };

/**
 * The preparation recipe. Field values are validated at runtime, so callers
 * may hand this untrusted persisted data; stale algorithm/version/name values
 * are refused.
 */
export interface ViewPreparationRecipe {
  readonly format: string;
  readonly version: number;
  readonly kind: string;
  readonly algorithm: string;
  /** The sources this recipe reads; each must match a supplied raster exactly. */
  readonly sources: readonly SourceIdentity[];
  readonly palette: string;
  /**
   * The colours the game shows for indices 0..15 that sources were matched
   * against. Absent means EGA, so recipes written before this field keep
   * reproducing their exact bytes. Any other id needs its table passed to
   * `prepareView` as data.
   */
  readonly paletteId?: string | undefined;
  readonly mask: ViewRecipeMask;
  readonly frames: readonly ViewRecipeCel[];
  readonly loops: readonly ViewRecipeLoop[];
  /** Optional native VIEW description string (stored in the payload). */
  readonly description?: string | undefined;
}

interface CropLossCount {
  readonly opaque: number;
  readonly transparent: number;
}

interface CelDiagnostics {
  /** Source-space window the canvas sampled (edges; left/right may be fractional). */
  readonly window: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  readonly regionPixels: number;
  readonly canvasPixels: number;
  /** Opaque region pixels inside the sampled window (before sampling loss). */
  readonly windowOpaque: number;
  /** Opaque pixels in the finished canvas. */
  readonly opaque: number;
  /** Sampled pixels dropped by the alpha threshold. */
  readonly alphaErased: number;
  /** Sampled pixels dropped by the colour key (0 without key mode). */
  readonly keyErased: number;
  /** EGA index of the key colour, or null without key mode. */
  readonly keyIndex: number | null;
  /** Bitmask (bit i = EGA index i) of colours used by opaque pixels. */
  readonly usedEgaMask: number;
  /** Region pixels the window never sampled, split by cause. */
  readonly cropLoss: {
    readonly belowBaseline: CropLossCount;
    readonly outsideCanvas: CropLossCount;
  };
}

interface PreparedCel {
  readonly id: string;
  readonly source: SourceIdentity;
  readonly region: CelRegion;
  readonly width: number;
  readonly height: number;
  /** Native baseline row of the cel: always `height - 1`. */
  readonly baseline: number;
  /** EGA nibble per canvas pixel, row-major; transparent cells hold `transparentIndex`. */
  readonly pixels: Uint8Array;
  /** 1 = opaque, 0 = transparent, row-major. */
  readonly mask: Uint8Array;
  /** EGA index the cel reserves for transparency; null when none is free. */
  readonly transparentIndex: number | null;
  readonly diagnostics: CelDiagnostics;
}

interface PreparedViewLoop {
  readonly id: string;
  readonly facing: ViewFacing | null;
  readonly kind: "cels" | "mirror";
  /** Cel ids in cel order (empty for mirror loops). */
  readonly frameIds: readonly string[];
  /** Resolved earlier loop index for kind "mirror", else null. */
  readonly mirrorOf: number | null;
}

export interface PreparedView {
  readonly profileId: string;
  readonly algorithm: string;
  /** Prepared cels in recipe order, keyed by their stable ids. */
  readonly cels: readonly PreparedCel[];
  readonly loops: readonly PreparedViewLoop[];
  /** The exact input `payload` was encoded from. */
  readonly input: BuildViewInput;
  /** The native VIEW payload: buildView(input, profile), decode-verified. */
  readonly payload: Uint8Array;
  readonly diagnostics: {
    readonly limits: typeof PREPARATION_LIMITS;
    readonly totals: {
      readonly preparedCels: number;
      readonly loops: number;
      readonly cels: number;
      readonly preparedPixels: number;
      readonly regionPixels: number;
      readonly payloadBytes: number;
    };
  };
}

function fail(message: string): never {
  throw new RangeError(message);
}

function checkInt(value: number, min: number, max: number, what: string): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    fail(`${what} must be an integer ${min}..${max} (got ${String(value)})`);
  }
}

function checkIdentity(ref: SourceIdentity, what: string): void {
  if (ref === null || typeof ref !== "object") fail(`${what} must be a source identity object`);
  if (typeof ref.id !== "string" || ref.id.length === 0) {
    fail(`${what}.id must be a non-empty string`);
  }
  if (typeof ref.incarnation !== "string" || ref.incarnation.length === 0) {
    fail(`${what}.incarnation must be a non-empty string`);
  }
  checkInt(ref.revision, 0, Number.MAX_SAFE_INTEGER, `${what}.revision`);
}

function sameIdentity(a: SourceIdentity, b: SourceIdentity): boolean {
  return a.id === b.id && a.incarnation === b.incarnation && a.revision === b.revision;
}

function identityKey(identity: SourceIdentity): string {
  return `${identity.id} ${identity.incarnation} ${identity.revision}`;
}

function samePixels(a: Uint8Array, b: Uint8Array | readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** A horizontally flipped copy — the explicit remedy offered when a native
 * mirror loop is not representable.
 * @public */
export function flipSheetCel(cel: SheetCel): SheetCel {
  return {
    width: cel.width,
    height: cel.height,
    pixels: mirrorPixels(cel.pixels, cel.width, cel.height),
    mask: mirrorPixels(cel.mask, cel.width, cel.height),
  };
}

interface ResolvedCel {
  readonly spec: ViewRecipeCel;
  readonly raster: SourceRaster;
}

interface ResolvedLoop {
  readonly spec: ViewRecipeLoop;
  /** Cel cel indexes into the cel table (content loops only). */
  readonly celIndexes: readonly number[];
  /** Earlier loop index this loop aliases (mirror loops only). */
  readonly mirrorOf: number | null;
}

const FACING_VALUES: readonly ViewFacing[] = ["right", "left", "down", "up"];

interface GeneratedSampling {
  /** Source pixels per logical output row. Each logical column is twice as wide. */
  readonly numerator: number;
  readonly denominator: number;
}

function gridRegions(width: number, height: number, rows: number, columns: number): CelRegion[] {
  return Array.from({ length: rows * columns }, (_, i) => {
    const column = i % columns;
    const row = Math.floor(i / columns);
    const x = Math.floor((column * width) / columns);
    const y = Math.floor((row * height) / rows);
    return {
      x,
      y,
      width: Math.floor(((column + 1) * width) / columns) - x,
      height: Math.floor(((row + 1) * height) / rows) - y,
    };
  });
}

function foregroundBounds(mask: Uint8Array, stride: number, area: CelRegion) {
  let left = area.x + area.width;
  let right = area.x;
  let top = area.y + area.height;
  let bottom = area.y;
  let count = 0;
  let sumX = 0;
  for (let y = area.y; y < area.y + area.height; y++) {
    for (let x = area.x; x < area.x + area.width; x++) {
      if (mask[y * stride + x] !== 1) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      count++;
      sumX += x;
    }
  }
  return {
    count,
    centerX: Math.round(sumX / count + 0.5),
    region: { x: left, y: top, width: right - left, height: bottom - top },
  };
}

/** Erase small components while retaining diagonal connections in the source drawing. */
function removeSourceSpeckles(
  mask: Uint8Array,
  width: number,
  height: number,
  minimum: number,
): CelRegion[] {
  const regions: CelRegion[] = [];
  const queue = new Uint32Array(mask.length);
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== 1) continue;
    let size = 1;
    let left = width;
    let right = 0;
    let top = height;
    let bottom = 0;
    queue[0] = i;
    mask[i] = 2;
    for (let cursor = 0; cursor < size; cursor++) {
      const current = queue[cursor]!;
      const x = current % width;
      const y = Math.floor(current / width);
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
      for (let ny = Math.max(0, y - 1); ny <= Math.min(height - 1, y + 1); ny++) {
        for (let nx = Math.max(0, x - 1); nx <= Math.min(width - 1, x + 1); nx++) {
          const next = ny * width + nx;
          if (mask[next] !== 1) continue;
          mask[next] = 2;
          queue[size++] = next;
        }
      }
    }
    if (size >= minimum) {
      regions.push({ x: left, y: top, width: right - left, height: bottom - top });
    } else {
      for (let p = 0; p < size; p++) mask[queue[p]!] = 0;
    }
  }
  for (let i = 0; i < mask.length; i++) if (mask[i] === 2) mask[i] = 1;
  return regions;
}

/** Merge overlapping 1D intervals into separated bands, returning midpoint split edges when the count matches. */
function bandEdges(
  intervals: readonly (readonly [number, number])[],
  expected: number,
  extent: number,
): number[] | null {
  const bands: { start: number; end: number }[] = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = bands.at(-1);
    if (last && last.end >= start) last.end = Math.max(last.end, end);
    else bands.push({ start, end });
  }
  if (bands.length !== expected) return null;
  return [
    0,
    ...bands.slice(1).map(({ start }, i) => Math.floor((bands[i]!.end + start) / 2)),
    extent,
  ];
}

function containsRegion(cell: CelRegion, part: CelRegion): boolean {
  return (
    part.x >= cell.x &&
    part.y >= cell.y &&
    part.x + part.width <= cell.x + cell.width &&
    part.y + part.height <= cell.y + cell.height
  );
}

/** Keep sheets with uneven spacing when rows and poses are separated by clear gutters. */
function sheetRegions(
  components: readonly CelRegion[],
  mask: Uint8Array,
  width: number,
  height: number,
  rows: number,
  columns: number,
): CelRegion[] | null {
  const nominalRows = Array.from({ length: rows + 1 }, (_, row) =>
    row === rows ? height : Math.floor((row * height) / rows),
  );
  const nominalCols = Array.from({ length: columns + 1 }, (_, col) =>
    col === columns ? width : Math.floor((col * width) / columns),
  );
  // Prefer unambiguous vertical row gutters first so drifting rows with detached
  // accessories stay grouped together; fall back to nominal rows when projections touch.
  const rowEdges =
    rows === 1
      ? [0, height]
      : (bandEdges(
          components.map(({ y, height: h }) => [y, y + h] as const),
          rows,
          height,
        ) ?? nominalRows);
  const regions: CelRegion[] = [];
  for (let row = 0; row < rows; row++) {
    const y0 = rowEdges[row]!;
    const y1 = rowEdges[row + 1]!;
    const rowComponents =
      rows === 1 ? components : components.filter(({ y, height: h }) => y >= y0 && y + h <= y1);
    const nominalRowCells: CelRegion[] = Array.from({ length: columns }, (_, col) => ({
      x: nominalCols[col]!,
      y: y0,
      width: nominalCols[col + 1]! - nominalCols[col]!,
      height: y1 - y0,
    }));
    // On multi-row sheets, keep nominal columns for any row whose poses already sit
    // cleanly inside every nominal cell (so detached parts or touching x-projections
    // cannot mislead gutter inference, and one drifting row never disturbs clean rows).
    if (
      rows > 1 &&
      rowComponents.every((part) => nominalRowCells.some((cell) => containsRegion(cell, part))) &&
      nominalRowCells.every((cell) => foregroundBounds(mask, width, cell).count > 0)
    ) {
      regions.push(...nominalRowCells);
      continue;
    }
    const inferredCols = bandEdges(
      rowComponents.map(({ x, width: w }) => [x, x + w] as const),
      columns,
      width,
    );
    if (inferredCols && rows > 1) {
      // Guard against silently merging two poses and splitting another when a stray
      // boundary pixel knocks a multi-row sheet out of its nominal column grid:
      // each inferred cell's actual pose center must map to its matching nominal column.
      const posesAligned = Array.from({ length: columns }, (_, col) => {
        const x0 = inferredCols[col]!;
        const x1 = inferredCols[col + 1]!;
        let minX = width;
        let maxX = -1;
        for (const part of rowComponents) {
          if (part.x >= x0 && part.x + part.width <= x1) {
            if (part.x < minX) minX = part.x;
            if (part.x + part.width > maxX) maxX = part.x + part.width;
          }
        }
        if (maxX <= minX) return false;
        const poseCenter = (minX + maxX) / 2;
        return Math.floor((poseCenter * columns) / width) === col;
      }).every(Boolean);
      if (!posesAligned) return null;
    }
    const colEdges = inferredCols ?? nominalCols;
    for (let col = 0; col < columns; col++) {
      regions.push({
        x: colEdges[col]!,
        y: y0,
        width: colEdges[col + 1]! - colEdges[col]!,
        height: y1 - y0,
      });
    }
  }
  return regions;
}

function cleanGeneratedCel(mask: Uint8Array, rgba: Uint8Array, width: number) {
  const opaque = (i: number) => mask[i] === 1;
  const solid = (i: number) => opaque(i) && rgba[i * 4 + 3]! >= 192;
  const neighbours = (i: number) =>
    [
      i % width > 0 ? i - 1 : -1,
      (i % width) + 1 < width ? i + 1 : -1,
      i - width,
      i + width,
    ] as const;
  const remove: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (!opaque(i) || rgba[i * 4 + 3]! >= 192) continue;
    const adjacent = neighbours(i);
    const [left, right, up, down] = adjacent;
    if (
      adjacent.some(solid) &&
      !adjacent.every(opaque) &&
      !(solid(left) && solid(right)) &&
      !(solid(up) && solid(down))
    )
      remove.push(i);
  }
  for (const i of remove) mask[i] = 0;
  const singles: number[] = [];
  let hasConnectedArt = false;
  for (let i = 0; i < mask.length; i++) {
    if (!opaque(i)) continue;
    if (neighbours(i).some(opaque)) hasConnectedArt = true;
    else singles.push(i);
  }
  // A tiny intentional cel may be one dot or a thin diagonal.
  if (hasConnectedArt) for (const i of singles) mask[i] = 0;
}

/** Normalize model artwork on a shared square-pixel grid before packing native cels. */
export function prepareGeneratedView(
  image: Pick<SourceRaster, "width" | "height" | "rgba">,
  options: {
    rows: 1 | 3;
    columns: number;
    targetHeight: number;
    background: readonly [number, number, number] | null;
    transparent: boolean;
    paletteId: string;
    palette: readonly (readonly [number, number, number])[];
  },
  profile: AgiProfile,
): PreparedView {
  const { width, height, rgba } = image;
  const { rows, columns, targetHeight, background, transparent, paletteId, palette } = options;
  checkInt(columns, 1, 8, "cel count");
  checkInt(targetHeight, 4, 96, "target height");
  checkInt(width, columns, PREPARATION_LIMITS.maxSourceSide, "image sheet width");
  checkInt(height, rows, PREPARATION_LIMITS.maxSourceSide, "image sheet height");
  if (width * height > PREPARATION_LIMITS.maxSourcePixels || rgba.length !== width * height * 4)
    fail("image sheet dimensions must match its RGBA pixels and fit the source pixel limit.");

  const mask = new Uint8Array(width * height);
  for (let i = 0; i < mask.length; i++) {
    const offset = i * 4;
    if (
      rgba[offset + 3]! >= 128 &&
      (background === null || background.some((c, ch) => Math.abs(rgba[offset + ch]! - c) > 24))
    )
      mask[i] = 1;
  }
  const grid = gridRegions(width, height, rows, columns);
  const areas = grid
    .map((region) => foregroundBounds(mask, width, region).count)
    .filter((count) => count > 0)
    .sort((a, b) => a - b);
  const median =
    ((areas[Math.floor(areas.length / 2)] ?? 0) +
      (areas[Math.floor((areas.length - 1) / 2)] ?? 0)) /
    2;
  const components = removeSourceSpeckles(mask, width, height, median * 0.02);
  const fits = (cells: readonly CelRegion[]) =>
    components.every((part) => cells.some((cell) => containsRegion(cell, part)));
  const regions = sheetRegions(components, mask, width, height, rows, columns);
  if (!regions || !fits(regions))
    fail("a figure crosses a cell boundary. Generate a sheet with empty gutters between poses.");

  const frames = regions.map((region, i) => {
    const id = `row ${Math.floor(i / columns) + 1} column ${(i % columns) + 1}`;
    const { count, centerX, region: bounds } = foregroundBounds(mask, width, region);
    if (!count) fail(`${id} is empty. Generate a visible pose for every cell.`);
    const halfWidth = Math.max(centerX - bounds.x, bounds.x + bounds.width - centerX);
    return { id, region: transparent ? region : bounds, centerX, bounds, halfWidth };
  });
  const tallest = Math.max(...frames.map((frame) => frame.bounds.height));
  const widestHalf = Math.max(...frames.map((frame) => frame.halfWidth));
  const numerator = Math.max(tallest, Math.ceil((widestHalf * targetHeight) / SCREEN_WIDTH));
  const outputHeight = Math.ceil((tallest * targetHeight) / numerator);
  const outputWidths = Array.from({ length: rows }, (_, row) => {
    const rowHalf = Math.max(
      ...frames.slice(row * columns, (row + 1) * columns).map((frame) => frame.halfWidth),
    );
    return 2 * Math.ceil((rowHalf * targetHeight) / (2 * numerator));
  });

  // Key the original RGB rather than a palette index, so a nearby foreground
  // colour can quantize to the same EGA index without disappearing.
  const cleaned = new Uint8Array(rgba);
  for (let i = 0; i < mask.length; i++) {
    if (!transparent) cleaned[i * 4 + 3] = 255;
    else if (mask[i] !== 1) cleaned[i * 4 + 3] = 0;
  }
  const identity = { id: "generated-sheet", incarnation: "image", revision: 0 };
  const loops: ViewRecipeLoop[] = outputWidths.map((_, row) => ({
    id: `row-${row + 1}`,
    frameIds: frames.slice(row * columns, (row + 1) * columns).map((frame) => frame.id),
  }));
  if (rows === 3) loops.splice(1, 0, { id: "left", mirrorOf: "row-1", explicitlyApproved: true });

  return prepareViewRasters(
    [{ identity, width, height, rgba: cleaned }],
    {
      format: "agi.preparation",
      version: 1,
      kind: "view",
      algorithm: VIEW_PREPARATION_ALGORITHM,
      sources: [identity],
      palette: "ega-weighted-243-v1",
      paletteId,
      mask: { alphaThreshold: 128, key: null },
      frames: frames.map(({ id, region, centerX, bounds }, i) => {
        const outputWidth = outputWidths[Math.floor(i / columns)]!;
        return {
          id,
          source: identity,
          region,
          outputWidth,
          outputHeight,
          sourceAnchor: { x: centerX, baselineEdgeY: bounds.y + bounds.height },
          outputAnchorX: Math.floor(outputWidth / 2),
          sample: "nearest-centre-v1",
          allowCropBelowBaseline: false,
          allowCropOutsideCanvas: false,
        };
      }),
      loops,
    },
    profile,
    { [paletteId]: palette },
    { numerator, denominator: targetHeight },
  );
}

/**
 * Prepare a native VIEW from canonical rasters and an explicit recipe.
 *
 * Throws RangeError naming the offending field or cel on any invalid input;
 * all shape/coordinate/bounds failures are raised before any raster is
 * scanned or output buffer allocated.
 */
export function prepareView(
  rasters: readonly SourceRaster[],
  recipe: ViewPreparationRecipe,
  profile: AgiProfile,
  /** Tables for the recipe's `paletteId` when it is not EGA, keyed by id. */
  palettes: Readonly<Record<string, readonly (readonly [number, number, number])[]>> = {},
): PreparedView {
  return prepareViewRasters(rasters, recipe, profile, palettes);
}

function prepareViewRasters(
  rasters: readonly SourceRaster[],
  recipe: ViewPreparationRecipe,
  profile: AgiProfile,
  palettes: Readonly<Record<string, readonly (readonly [number, number, number])[]>>,
  generated?: GeneratedSampling,
): PreparedView {
  // ---- Phase 1: recipe shape, pinned algorithms and static native bounds ----
  if (recipe === null || typeof recipe !== "object") fail("recipe must be an object");
  if (recipe.format !== "agi.preparation") {
    fail(`unsupported recipe format "${String(recipe.format)}" (expected "agi.preparation")`);
  }
  if (recipe.version !== 1) {
    fail(`unsupported recipe version ${String(recipe.version)} (expected 1)`);
  }
  if (recipe.kind !== "view") {
    fail(`unsupported preparation kind "${String(recipe.kind)}" (expected "view")`);
  }
  if (recipe.algorithm !== VIEW_PREPARATION_ALGORITHM) {
    fail(
      `unsupported preparation algorithm "${String(recipe.algorithm)}" ` +
        `(expected "${VIEW_PREPARATION_ALGORITHM}")`,
    );
  }
  if (recipe.palette !== "ega-weighted-243-v1") {
    fail(`unsupported palette "${String(recipe.palette)}" (expected "ega-weighted-243-v1")`);
  }

  let palette: readonly (readonly [number, number, number])[] | undefined;
  if (recipe.paletteId !== undefined && recipe.paletteId !== "ega") {
    palette = Object.hasOwn(palettes, recipe.paletteId) ? palettes[recipe.paletteId] : undefined;
    if (palette === undefined || palette.length !== 16)
      fail(`recipe.paletteId "${recipe.paletteId}" has no sixteen-colour table`);
  }

  const maskSpec = recipe.mask;
  if (maskSpec === null || typeof maskSpec !== "object") fail("recipe.mask must be an object");
  const alphaThreshold = maskSpec.alphaThreshold;
  checkInt(alphaThreshold, 0, 255, "mask.alphaThreshold");
  let keyIndex: number | null = null;
  let keyColor: readonly [number, number, number] | null = null;
  const key = maskSpec.key;
  if (key !== null) {
    if (typeof key !== "object") {
      fail("mask.key must be null or an explicit key object");
    }
    if (key.mode !== "ega-index-v1") {
      fail(`unsupported mask.key.mode "${String(key.mode)}" (expected "ega-index-v1")`);
    }
    const rgb = key.rgb;
    if (
      !Array.isArray(rgb) ||
      rgb.length !== 3 ||
      !rgb.every((c) => Number.isInteger(c) && c >= 0 && c <= 255)
    ) {
      fail("mask.key.rgb must be three integers 0..255");
    }
    keyColor = [rgb[0]!, rgb[1]!, rgb[2]!];
    keyIndex = nearestEgaIndex(rgb[0]!, rgb[1]!, rgb[2]!, palette);
  }

  if (!Array.isArray(recipe.sources)) fail("recipe.sources must be an array");
  for (const [i, ref] of recipe.sources.entries()) {
    checkIdentity(ref, `recipe.sources[${i}]`);
  }

  if (!Array.isArray(recipe.frames) || recipe.frames.length === 0) {
    fail("recipe.frames must be a non-empty array");
  }
  const celIndexById = new Map<string, number>();
  let preparedPixels = 0;
  let regionPixels = 0;
  for (const [i, cel] of recipe.frames.entries()) {
    const what = `frames[${i}]${typeof cel?.id === "string" ? ` "${cel.id}"` : ""}`;
    if (cel === null || typeof cel !== "object") fail(`${what} must be an object`);
    if (typeof cel.id !== "string" || cel.id.length === 0) {
      fail(`${what}.id must be a non-empty string`);
    }
    if (celIndexById.has(cel.id)) fail(`duplicate cel id "${cel.id}"`);
    celIndexById.set(cel.id, i);
    checkIdentity(cel.source, `${what}.source`);
    const region = cel.region;
    if (region === null || typeof region !== "object") fail(`${what}.region must be an object`);
    checkInt(region.x, 0, Number.MAX_SAFE_INTEGER, `${what}.region.x`);
    checkInt(region.y, 0, Number.MAX_SAFE_INTEGER, `${what}.region.y`);
    checkInt(region.width, 1, Number.MAX_SAFE_INTEGER, `${what}.region.width`);
    checkInt(region.height, 1, Number.MAX_SAFE_INTEGER, `${what}.region.height`);
    checkInt(cel.outputWidth, 1, SCREEN_WIDTH, `${what}.outputWidth`);
    checkInt(cel.outputHeight, 1, SCREEN_HEIGHT, `${what}.outputHeight`);
    const anchor = cel.sourceAnchor;
    if (anchor === null || typeof anchor !== "object") {
      fail(`${what}.sourceAnchor must be an object`);
    }
    if (!Number.isInteger(anchor.x) || anchor.x < 0) {
      fail(`${what}.sourceAnchor.x must be a non-negative integer (got ${String(anchor.x)})`);
    }
    if (!Number.isInteger(anchor.baselineEdgeY) || anchor.baselineEdgeY < 0) {
      fail(
        `${what}.sourceAnchor.baselineEdgeY must be a non-negative integer ` +
          `(got ${String(anchor.baselineEdgeY)})`,
      );
    }
    checkInt(cel.outputAnchorX, 0, cel.outputWidth, `${what}.outputAnchorX`);
    if (cel.sample !== "nearest-centre-v1") {
      fail(`${what}.sample "${String(cel.sample)}" is unsupported (expected "nearest-centre-v1")`);
    }
    if (typeof cel.allowCropBelowBaseline !== "boolean") {
      fail(`${what}.allowCropBelowBaseline must be an explicit boolean`);
    }
    if (typeof cel.allowCropOutsideCanvas !== "boolean") {
      fail(`${what}.allowCropOutsideCanvas must be an explicit boolean`);
    }
    preparedPixels += cel.outputWidth * cel.outputHeight;
    regionPixels += region.width * region.height;
  }
  if (preparedPixels > PREPARATION_LIMITS.maxPreparedPixels) {
    fail(
      `frames would prepare ${preparedPixels} canvas pixels, ` +
        `over the ${PREPARATION_LIMITS.maxPreparedPixels} limit`,
    );
  }
  if (regionPixels > PREPARATION_LIMITS.maxRegionPixels) {
    fail(
      `frames would scan ${regionPixels} region pixels, ` +
        `over the ${PREPARATION_LIMITS.maxRegionPixels} limit`,
    );
  }

  if (!Array.isArray(recipe.loops) || recipe.loops.length === 0) {
    fail("recipe.loops must be a non-empty array");
  }
  if (recipe.loops.length > PREPARATION_LIMITS.maxLoops) {
    fail(
      `view must have at most ${PREPARATION_LIMITS.maxLoops} loops (got ${recipe.loops.length})`,
    );
  }
  const packed = profile.packedViewLoopHeader;
  const maxCels = packed ? 15 : 255;
  const loopIndexById = new Map<string, number>();
  const resolvedLoops: ResolvedLoop[] = [];
  const referencedCels = new Set<number>();
  let celTotal = 0;
  for (const [i, loop] of recipe.loops.entries()) {
    const what = `loops[${i}]${typeof loop?.id === "string" ? ` "${loop.id}"` : ""}`;
    if (loop === null || typeof loop !== "object") fail(`${what} must be an object`);
    if (typeof loop.id !== "string" || loop.id.length === 0) {
      fail(`${what}.id must be a non-empty string`);
    }
    if (loopIndexById.has(loop.id)) fail(`duplicate loop id "${loop.id}"`);
    loopIndexById.set(loop.id, i);
    if (loop.facing !== undefined && !FACING_VALUES.includes(loop.facing)) {
      fail(`${what}.facing must be one of ${FACING_VALUES.join("/")} (got ${String(loop.facing)})`);
    }
    const hasCels = "frameIds" in loop && loop.frameIds !== undefined;
    const hasMirror = "mirrorOf" in loop && loop.mirrorOf !== undefined;
    if (hasCels === hasMirror) {
      fail(`${what} must declare exactly one of frameIds or mirrorOf`);
    }
    if (hasCels) {
      const frameIds = (loop as { frameIds: readonly string[] }).frameIds;
      if (!Array.isArray(frameIds) || frameIds.length === 0) {
        fail(`${what}.frameIds must be a non-empty array`);
      }
      if (frameIds.length > maxCels) {
        fail(
          `${what} declares ${frameIds.length} cels; profile "${profile.id}" allows at most ${maxCels}`,
        );
      }
      const indexes: number[] = [];
      for (const celId of frameIds) {
        const index = celIndexById.get(celId);
        if (index === undefined) {
          fail(`${what} references unknown cel id "${String(celId)}"`);
        }
        referencedCels.add(index);
        indexes.push(index);
      }
      celTotal += frameIds.length;
      resolvedLoops.push({ spec: loop, celIndexes: indexes, mirrorOf: null });
    } else {
      const mirrorSpec = loop as { mirrorOf: string; explicitlyApproved: boolean };
      const mirrorOf = mirrorSpec.mirrorOf;
      if (mirrorSpec.explicitlyApproved !== true) {
        fail(
          `${what} is a mirrored loop; mirroring requires explicitlyApproved: true ` +
            `(asymmetric art must not be mirrored silently)`,
        );
      }
      const target = loopIndexById.get(mirrorOf);
      if (target === undefined || target >= i) {
        fail(`${what}.mirrorOf "${String(mirrorOf)}" must name an earlier loop`);
      }
      // buildView materializes the requested facing when the profile's
      // mutable orientation field cannot share it stably (F-VIEWS-01).
      resolvedLoops.push({ spec: loop, celIndexes: [], mirrorOf: target });
    }
  }

  if (recipe.description !== undefined) {
    if (typeof recipe.description !== "string") fail("recipe.description must be a string");
    for (let i = 0; i < recipe.description.length; i++) {
      const byte = recipe.description.charCodeAt(i);
      if (byte === 0 || byte > 255) {
        fail(`recipe.description character ${i} does not fit a non-zero byte`);
      }
    }
  }

  // Payload lower bound: header + loop table, then per content loop the cel
  // count byte, cel offset table and per cel the 3-byte header plus one
  // terminator byte per row. Fails oversized recipes before any raster work.
  let minPayloadBytes = 5 + recipe.loops.length * 2;
  for (const loop of resolvedLoops) {
    if (loop.mirrorOf !== null) continue;
    let loopBytes = 1 + loop.celIndexes.length * 2;
    for (const celIndex of loop.celIndexes) {
      loopBytes += 3 + recipe.frames[celIndex]!.outputHeight;
    }
    minPayloadBytes += loopBytes;
  }
  if (recipe.description !== undefined) minPayloadBytes += recipe.description.length + 1;
  if (minPayloadBytes > PREPARATION_LIMITS.maxPayloadBytes) {
    fail(
      `view payload cannot fit: minimum encoding is ${minPayloadBytes} bytes, ` +
        `over the ${PREPARATION_LIMITS.maxPayloadBytes} limit`,
    );
  }

  // ---- Phase 2: supplied raster registry and source-bound checks ----
  if (!Array.isArray(rasters) || rasters.length === 0) {
    fail("at least one source raster is required");
  }
  if (rasters.length > PREPARATION_LIMITS.maxSources) {
    fail(
      `at most ${PREPARATION_LIMITS.maxSources} sources per preparation (got ${rasters.length})`,
    );
  }
  const rasterByIdentity = new Map<string, SourceRaster>();
  let sourceBytes = 0;
  for (const [i, raster] of rasters.entries()) {
    const what = `sources[${i}]`;
    if (raster === null || typeof raster !== "object") fail(`${what} must be an object`);
    checkIdentity(raster.identity, `${what}.identity`);
    checkInt(raster.width, 1, PREPARATION_LIMITS.maxSourceSide, `${what}.width`);
    checkInt(raster.height, 1, PREPARATION_LIMITS.maxSourceSide, `${what}.height`);
    if (raster.width * raster.height > PREPARATION_LIMITS.maxSourcePixels) {
      fail(
        `${what} is ${raster.width}x${raster.height} = ${raster.width * raster.height} pixels, ` +
          `over the ${PREPARATION_LIMITS.maxSourcePixels} limit`,
      );
    }
    const expected = raster.width * raster.height * 4;
    if (raster.rgba.length !== expected) {
      fail(
        `${what}.rgba length ${raster.rgba.length} does not match ` +
          `${raster.width}x${raster.height}x4 = ${expected}`,
      );
    }
    sourceBytes += raster.rgba.length;
    if (sourceBytes > PREPARATION_LIMITS.maxSourceBytes) {
      fail(`supplied sources exceed ${PREPARATION_LIMITS.maxSourceBytes} aggregate bytes`);
    }
    const keyName = identityKey(raster.identity);
    if (rasterByIdentity.has(keyName)) {
      fail(`two supplied rasters share identity ${keyName}`);
    }
    rasterByIdentity.set(keyName, raster);
  }

  const declaredSources: SourceIdentity[] = recipe.sources;
  const declaredKeySet = new Set<string>();
  for (const ref of declaredSources) {
    const keyName = identityKey(ref);
    if (declaredKeySet.has(keyName)) fail(`recipe.sources lists ${keyName} twice`);
    declaredKeySet.add(keyName);
    if (!rasterByIdentity.has(keyName)) {
      fail(
        `recipe declares source ${keyName} but no matching raster was supplied ` +
          `(stale or missing source — refusing to reinterpret)`,
      );
    }
  }

  const resolvedCels: ResolvedCel[] = recipe.frames.map((cel, i) => {
    const what = `frames[${i}] "${cel.id}"`;
    if (!declaredSources.some((ref) => sameIdentity(ref, cel.source))) {
      fail(`${what}.source ${identityKey(cel.source)} is not declared in recipe.sources`);
    }
    const raster = rasterByIdentity.get(identityKey(cel.source));
    if (raster === undefined) {
      fail(
        `${what}.source ${identityKey(cel.source)} does not match any supplied raster ` +
          `(stale or missing source — refusing to reinterpret)`,
      );
    }
    const { region } = cel;
    if (region.x + region.width > raster.width || region.y + region.height > raster.height) {
      fail(
        `${what}.region ${region.x},${region.y} ${region.width}x${region.height} extends past ` +
          `source ${raster.width}x${raster.height} (crops are never clamped)`,
      );
    }
    if (cel.sourceAnchor.x > raster.width) {
      fail(`${what}.sourceAnchor.x ${cel.sourceAnchor.x} is past source width ${raster.width}`);
    }
    if (cel.sourceAnchor.baselineEdgeY > raster.height) {
      fail(
        `${what}.sourceAnchor.baselineEdgeY ${cel.sourceAnchor.baselineEdgeY} is past ` +
          `source height ${raster.height}`,
      );
    }
    return { spec: cel, raster };
  });

  // ---- Phase 3: per-cel sampling, clip approval and quantisation ----
  const cels: PreparedCel[] = [];
  const sheetCels: SheetCel[] = [];
  for (const { spec: cel, raster } of resolvedCels) {
    const prepared = prepareCel(
      cel,
      raster,
      alphaThreshold,
      keyIndex,
      keyColor,
      palette,
      generated,
    );
    if (referencedCels.has(celIndexById.get(cel.id)!) && prepared.transparentIndex === null) {
      fail(
        `cel "${cel.id}" uses all 16 EGA colours in opaque pixels; no index remains ` +
          `for native transparency — a palette remap is required`,
      );
    }
    cels.push(prepared);
    sheetCels.push({
      width: prepared.width,
      height: prepared.height,
      pixels: prepared.pixels,
      mask: prepared.mask,
    });
  }

  // ---- Phase 4: pack through the shared helpers, then decode-verify ----
  const layoutLoops: SheetLoopLayout[] = resolvedLoops.map((loop) =>
    loop.mirrorOf === null ? { cels: loop.celIndexes } : { mirrorOf: loop.mirrorOf },
  );
  const input = sheetViewInput(sheetCels, {
    loops: layoutLoops,
    ...(keyIndex !== null ? { preferTransparent: keyIndex } : {}),
    ...(recipe.description !== undefined ? { description: recipe.description } : {}),
  });
  const payload = buildView(input, profile);
  verifyEncoded(input, resolvedLoops, payload, profile);

  const loops: PreparedViewLoop[] = resolvedLoops.map((loop) => {
    const spec = loop.spec;
    return {
      id: spec.id,
      facing: spec.facing ?? null,
      kind: loop.mirrorOf === null ? "cels" : "mirror",
      frameIds:
        loop.mirrorOf === null ? [...(spec as { frameIds: readonly string[] }).frameIds] : [],
      mirrorOf: loop.mirrorOf,
    };
  });

  return {
    profileId: profile.id,
    algorithm: recipe.algorithm,
    cels,
    loops,
    input,
    payload,
    diagnostics: {
      limits: { ...PREPARATION_LIMITS },
      totals: {
        preparedCels: cels.length,
        loops: recipe.loops.length,
        cels: celTotal,
        preparedPixels,
        regionPixels,
        payloadBytes: payload.length,
      },
    },
  };
}

/**
 * Sample, clip-check and quantise one cel. The output canvas is ow x oh
 * logical pixels; the sampled window is the source-space rect derived from
 * the anchors described in this file's header.
 */
function prepareCel(
  cel: ViewRecipeCel,
  raster: SourceRaster,
  alphaThreshold: number,
  keyIndex: number | null,
  keyColor: readonly [number, number, number] | null,
  palette: readonly (readonly [number, number, number])[] | undefined,
  generated?: GeneratedSampling,
): PreparedCel {
  const { x: rx, y: ry, width: rw, height: rh } = cel.region;
  const ow = cel.outputWidth;
  const oh = cel.outputHeight;
  const baseline = cel.sourceAnchor.baselineEdgeY;
  // Use rational window edges even when the generated sheet has fractional
  // source pixels per logical row or column.
  const denominator = generated?.denominator ?? 1;
  const sw = generated ? ow * 2 * generated.numerator : rw;
  const sh = generated ? oh * generated.numerator : rh;
  const xDenominator = ow * denominator;
  const yDenominator = oh * denominator;
  const wLeftNum = xDenominator * cel.sourceAnchor.x - cel.outputAnchorX * sw;
  const wRightNum = wLeftNum + sw * ow;
  const wTopNum = baseline * denominator - sh;

  const rgba = raster.rgba;
  const srcWidth = raster.width;
  const isOpaque = (offset: number): boolean =>
    rgba[offset + 3]! >= alphaThreshold &&
    (keyIndex === null ||
      nearestEgaIndex(rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!, palette) !== keyIndex);

  const belowBaseline: { opaque: number; transparent: number } = { opaque: 0, transparent: 0 };
  const outsideCanvas: { opaque: number; transparent: number } = { opaque: 0, transparent: 0 };
  let windowOpaque = 0;
  for (let sy = ry; sy < ry + rh; sy++) {
    if (sy >= baseline) {
      for (let sx = rx; sx < rx + rw; sx++) {
        belowBaseline[isOpaque((sy * srcWidth + sx) * 4) ? "opaque" : "transparent"]++;
      }
      continue;
    }
    const aboveWindow = (sy + 1) * denominator <= wTopNum;
    for (let sx = rx; sx < rx + rw; sx++) {
      // Pixel interval [sx, sx+1) is inside the window iff it intersects
      // [W_left, W_right): (sx+1)*ow > wLeftNum && sx*ow < wRightNum.
      const inside =
        !aboveWindow && (sx + 1) * xDenominator > wLeftNum && sx * xDenominator < wRightNum;
      if (!inside) {
        outsideCanvas[isOpaque((sy * srcWidth + sx) * 4) ? "opaque" : "transparent"]++;
      } else if (isOpaque((sy * srcWidth + sx) * 4)) {
        windowOpaque++;
      }
    }
  }
  if (belowBaseline.opaque > 0 && !cel.allowCropBelowBaseline) {
    fail(
      `cel "${cel.id}": ${belowBaseline.opaque} opaque source pixel(s) sit below ` +
        `baselineEdgeY ${baseline}; move the baseline or region, or set ` +
        `allowCropBelowBaseline to approve the crop`,
    );
  }
  if (outsideCanvas.opaque > 0 && !cel.allowCropOutsideCanvas) {
    fail(
      `cel "${cel.id}": ${outsideCanvas.opaque} opaque source pixel(s) fall outside ` +
        `the ${ow}x${oh} output canvas; adjust the region, anchors or output size, ` +
        `or set allowCropOutsideCanvas to approve the crop`,
    );
  }

  const canvas = new Uint8Array(ow * oh * 4);
  const sampled = new Uint8Array(ow * oh);
  for (let oy = 0; oy < oh; oy++) {
    const sy = Math.floor((2 * oh * wTopNum + (2 * oy + 1) * sh) / (2 * yDenominator));
    const inY = sy >= ry && sy < ry + rh;
    for (let ox = 0; ox < ow; ox++) {
      const sx = Math.floor((2 * wLeftNum + (2 * ox + 1) * sw) / (2 * xDenominator));
      if (!inY || sx < rx || sx >= rx + rw) continue;
      const src = (sy * srcWidth + sx) * 4;
      const dst = (oy * ow + ox) * 4;
      canvas[dst] = rgba[src]!;
      canvas[dst + 1] = rgba[src + 1]!;
      canvas[dst + 2] = rgba[src + 2]!;
      canvas[dst + 3] = rgba[src + 3]!;
      sampled[oy * ow + ox] = 1;
    }
  }

  // Border-key detection is always off for this path: new imports erase only
  // by alpha plus an explicit key, never by the old quantizer's border guess.
  const sheet = quantizeToEga(canvas, ow, oh, { alphaThreshold, keyColor, palette });

  // Padding is not source data: a threshold of 0 must not turn it into art.
  for (let i = 0; i < ow * oh; i++) {
    if (sampled[i] === 0) sheet.mask[i] = 0;
  }
  if (generated) cleanGeneratedCel(sheet.mask, canvas, ow);

  let opaque = 0;
  let alphaErased = 0;
  let keyErased = 0;
  let usedEgaMask = 0;
  for (let i = 0; i < ow * oh; i++) {
    if (sheet.mask[i] === 1) {
      opaque++;
      usedEgaMask |= 1 << sheet.pixels[i]!;
    } else if (sampled[i] === 1) {
      // Mask losses count source pixels the recipe erased; padding that never
      // sampled the region is not a loss.
      if (canvas[i * 4 + 3]! < alphaThreshold) alphaErased++;
      else if (keyIndex !== null) keyErased++;
    }
  }
  if (generated && opaque === 0) fail(`${cel.id} has no visible pixels at the requested size.`);
  let transparentIndex: number | null = keyIndex;
  if (transparentIndex === null) {
    for (let i = 0; i < 16; i++) {
      if ((usedEgaMask & (1 << i)) === 0) {
        transparentIndex = i;
        break;
      }
    }
  }
  if (transparentIndex !== null) {
    for (let i = 0; i < ow * oh; i++) {
      if (sheet.mask[i] === 0) sheet.pixels[i] = transparentIndex;
    }
  }

  return {
    id: cel.id,
    source: { ...cel.source },
    region: { ...cel.region },
    width: ow,
    height: oh,
    baseline: oh - 1,
    pixels: sheet.pixels,
    mask: sheet.mask,
    transparentIndex,
    diagnostics: {
      window: {
        left: wLeftNum / xDenominator,
        top: wTopNum / denominator,
        right: wRightNum / xDenominator,
        bottom: baseline,
      },
      regionPixels: rw * rh,
      canvasPixels: ow * oh,
      windowOpaque,
      opaque,
      alphaErased,
      keyErased,
      keyIndex,
      usedEgaMask,
      cropLoss: { belowBaseline, outsideCanvas },
    },
  };
}

/**
 * Decode-verify the built payload: every cel's displayed pixels must equal
 * the prepared pixels, with mirror loops showing their source loop's display
 * flipped. A mismatch means the encoding cannot express the recipe — refuse
 * rather than ship bytes that display differently.
 */
function verifyEncoded(
  input: BuildViewInput,
  loops: readonly ResolvedLoop[],
  payload: Uint8Array,
  profile: AgiProfile,
): void {
  const decoded = parseView(payload, profile);
  if (decoded.loops.length !== input.loops.length) {
    fail(`encoded view has ${decoded.loops.length} loops, expected ${input.loops.length}`);
  }
  const expectedByLoop: {
    width: number;
    height: number;
    transparent: number;
    pixels: Uint8Array;
  }[][] = [];
  for (const [i, loop] of loops.entries()) {
    const actual = decoded.loops[i]!;
    let expected: { width: number; height: number; transparent: number; pixels: Uint8Array }[];
    if (loop.mirrorOf === null) {
      expected = input.loops[i]!.cels!.map((cel) => ({
        width: cel.width,
        height: cel.height,
        transparent: typeof cel.transparentColor === "number" ? cel.transparentColor : 0,
        pixels: cel.pixels instanceof Uint8Array ? cel.pixels : Uint8Array.from(cel.pixels),
      }));
    } else {
      expected = expectedByLoop[loop.mirrorOf]!.map((cel) => ({
        width: cel.width,
        height: cel.height,
        transparent: cel.transparent,
        pixels: mirrorPixels(cel.pixels, cel.width, cel.height),
      }));
    }
    expectedByLoop.push(expected);
    if (actual.cels.length !== expected.length) {
      fail(`loop ${i} encodes ${actual.cels.length} cels, expected ${expected.length}`);
    }
    for (const [c, cel] of actual.cels.entries()) {
      const want = expected[c]!;
      const matches =
        cel.width === want.width &&
        cel.height === want.height &&
        cel.transparentColor === want.transparent &&
        samePixels(cel.pixels, want.pixels);
      if (!matches) {
        if (loop.mirrorOf !== null) {
          fail(
            `loop ${i} cannot be represented natively as a mirror of loop ${loop.mirrorOf} ` +
              `under profile "${profile.id}" — supply an explicit pixel-flipped ` +
              `independent copy instead`,
          );
        }
        fail(`loop ${i} cel ${c} failed the native encoding round-trip`);
      }
    }
  }
}
