/**
 * Pure Sierra AGI picture draw-tape compiler and ambient EGA vector generator
 * for the lazy-loaded GenesisShowreel stage.
 *
 * Imported only by the async GenesisShowreel component and unit tests so
 * Home and Play startup bundles stay untouched.
 */
import { renderPicture } from "../../../src/picture/renderer.ts";
import { DEFAULT_V2_PROFILE, type AgiProfile } from "../../../src/runtime/profile.ts";
import { createPictureSurface, SCREEN_HEIGHT, SCREEN_WIDTH } from "../../../src/types.ts";

export interface PictureDrawTape {
  /** Linear 160x168 cell indices written in exact Sierra command order. */
  readonly indices: Uint16Array;
  /** EGA palette color index (0..15) for each write step. */
  readonly colors: Uint8Array;
  /** Kind per step: 0 = vector stroke/plot, 1 = seed fill. */
  readonly kinds: Uint8Array;
  /** Total vector stroke writes in the tape. */
  readonly strokeCount: number;
  /** Total seed-fill writes in the tape. */
  readonly fillCount: number;
  /** Final 160x168 visual EGA buffer after full renderPicture decode. */
  readonly finalVisual: Uint8Array;
  /** Final 160x168 priority/control buffer (for optional Priority shimmer). */
  readonly finalPriority: Uint8Array;
  /** True when the picture contains shaped Priority or control regions (non-4). */
  readonly hasPriority: boolean;
  /** Deliberate slow stroke-phase duration in milliseconds. */
  readonly strokeDurationMs: number;
  /** Deliberate slow fill-phase duration in milliseconds. */
  readonly fillDurationMs: number;
}

const MIN_STROKE_MS = 1800;
const MAX_STROKE_MS = 3400;
const MIN_FILL_MS = 1500;
const MAX_FILL_MS = 2800;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Decode an authentic AGI PICTURE payload once and record every visual-channel
 * pixel write (separated into vector strokes vs flood fills) for intentionally
 * unhurried live replay on a 160x168 EGA canvas.
 */
export function buildPictureDrawTape(
  payload: Uint8Array,
  profile: AgiProfile = DEFAULT_V2_PROFILE,
): PictureDrawTape {
  const surface = createPictureSurface();
  const indicesList: number[] = [];
  const colorsList: number[] = [];
  const kindsList: number[] = [];
  let strokeCount = 0;
  let fillCount = 0;
  let lastIndex = -1;
  let lastColor = -1;
  let lastKind = -1;

  renderPicture(payload, surface, {
    profile,
    onVisualWrite(index, color, kind) {
      const k = kind === "fill" ? 1 : 0;
      if (index === lastIndex && color === lastColor && k === lastKind) return;
      lastIndex = index;
      lastColor = color;
      lastKind = k;
      indicesList.push(index);
      colorsList.push(color);
      kindsList.push(k);
      if (k === 1) fillCount += 1;
      else strokeCount += 1;
    },
  });

  let hasPriority = false;
  for (let i = 0; i < surface.priority.length; i++) {
    if (surface.priority[i] !== 4) {
      hasPriority = true;
      break;
    }
  }

  const strokeDurationMs =
    strokeCount === 0
      ? 0
      : clamp(Math.round(1400 + strokeCount * 0.45), MIN_STROKE_MS, MAX_STROKE_MS);
  const fillDurationMs =
    fillCount === 0 ? 0 : clamp(Math.round(1200 + fillCount * 0.08), MIN_FILL_MS, MAX_FILL_MS);

  return {
    indices: Uint16Array.from(indicesList),
    colors: Uint8Array.from(colorsList),
    kinds: Uint8Array.from(kindsList),
    strokeCount,
    fillCount,
    finalVisual: surface.visual.slice(),
    finalPriority: surface.priority.slice(),
    hasPriority,
    strokeDurationMs,
    fillDurationMs,
  };
}

export interface AmbientStroke {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly color: number;
}

/**
 * Classic 160x168 EGA perspective grid, mountain horizon and starfield strokes
 * drawn slowly while waiting for the first real PICTURE to compile.
 */
export function buildAmbientEgaStrokes(): readonly AmbientStroke[] {
  const strokes: AmbientStroke[] = [];
  const horizonY = 98;
  // Horizon line
  strokes.push({ x0: 0, y0: horizonY, x1: SCREEN_WIDTH - 1, y1: horizonY, color: 3 });
  // Distant Sierra wireframe mountains (cyan & blue)
  const ridge: readonly [number, number][] = [
    [0, horizonY],
    [22, 72],
    [44, 88],
    [68, 58],
    [94, 84],
    [118, 64],
    [142, 86],
    [159, 76],
  ];
  for (let i = 0; i < ridge.length - 1; i++) {
    const a = ridge[i]!;
    const b = ridge[i + 1]!;
    strokes.push({ x0: a[0], y0: a[1], x1: b[0], y1: b[1], color: 9 });
  }
  // Perspective floor lines radiating from center vanishing point
  const vanishX = 80;
  for (let i = -6; i <= 6; i++) {
    const bottomX = clamp(vanishX + i * 26, 0, SCREEN_WIDTH - 1);
    strokes.push({
      x0: vanishX + i * 5,
      y0: horizonY,
      x1: bottomX,
      y1: SCREEN_HEIGHT - 1,
      color: i === 0 ? 11 : 1,
    });
  }
  // Horizontal floor depth steps (increasing spacing toward foreground)
  const floorRows = [104, 111, 120, 132, 146, 162];
  for (const y of floorRows) {
    strokes.push({ x0: 0, y0: y, x1: SCREEN_WIDTH - 1, y1: y, color: 1 });
  }
  return strokes;
}
