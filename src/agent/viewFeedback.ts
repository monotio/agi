/** Bounded visual feedback from the compiled view resource. */
import { parseView } from "../view/view.ts";
import type { AgiProfile } from "../runtime/profile.ts";
import { encodePngAutoRgb } from "../picture/png.ts";
import { colourTableForProfile } from "../runtime/colourTables.ts";

const TILE_WIDTH = 80;
const TILE_HEIGHT = 64;
const MAX_FRAMES = 32;
const LEFT_EDGE = 8;
const BASELINE = TILE_HEIGHT - 5;
const PREVIEW_EXTRA = [
  [38, 43, 50],
  [49, 55, 63],
  [134, 144, 156],
] as const;

function sampleIndices(count: number, limit: number): number[] {
  const size = Math.min(count, limit);
  return Array.from({ length: size }, (_, i) =>
    size === 1 ? 0 : Math.round((i * (count - 1)) / (size - 1)),
  );
}

export function viewFeedback(payload: Uint8Array, profile: AgiProfile, num: number) {
  const view = parseView(payload, profile);
  const loops = sampleIndices(view.loops.length, 8);
  const totalFrames = view.loops.reduce((total, loop) => total + loop.cels.length, 0);
  let fit = 3;
  for (const loop of view.loops) {
    for (const cel of loop.cels) {
      fit = Math.min(
        fit,
        (TILE_WIDTH - LEFT_EDGE - 4) / (cel.width * 2),
        (BASELINE - 3) / cel.height,
      );
    }
  }
  // Every tile uses the same scale, including when a large cel requires reduction.
  const scale = fit >= 1 ? Math.floor(fit) : fit;
  const directionGuide =
    view.loops.length === 4
      ? "AGI automatic facing: L0 = right, L1 = left, L2 = down (front), L3 = up (back). Check each drawing against its assigned direction; fix.loop in game logic overrides automatic selection. "
      : view.loops.length === 2 || view.loops.length === 3
        ? "AGI automatic facing: L0 = right, L1 = left; up/down keep the current loop. "
        : "";
  const animationGuide = view.loops.some((loop) => loop.cels.length > 1)
    ? "VIEW stores artwork, not timing. Set cycle.time(object, variable) in room-entry logic using a safely reserved variable; 1 advances every logic cycle. For a quiet idle, start with 6-12 cycles per cel and verify the actual rate with playtest_room after acknowledging any modal. Replacing a view preserves object position: y is the bottom baseline, so a taller cel grows upward. "
    : "";
  const frames = loops.flatMap((loop) =>
    sampleIndices(view.loops[loop]!.cels.length, Math.floor(MAX_FRAMES / loops.length)).map(
      (cel) => ({ loop, cel }),
    ),
  );
  const columns = Math.min(4, frames.length);
  const width = columns * TILE_WIDTH;
  const height = Math.ceil(frames.length / columns) * TILE_HEIGHT;
  const surface = new Uint8Array(width * height);
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]!;
    const cel = view.loops[frame.loop]!.cels[frame.cel]!;
    const left = (i % columns) * TILE_WIDTH;
    const top = Math.floor(i / columns) * TILE_HEIGHT;
    for (let y = 4; y < TILE_HEIGHT - 4; y++) {
      for (let x = 4; x < TILE_WIDTH - 4; x++) {
        surface[(top + y) * width + left + x] = ((x >> 2) + (y >> 2)) % 2 ? 17 : 16;
      }
    }
    for (let y = 4; y <= BASELINE; y++) surface[(top + y) * width + left + LEFT_EDGE - 1] = 18;
    surface.fill(18, (top + BASELINE) * width + left + 4, (top + BASELINE) * width + left + 7);
    const w = Math.max(1, Math.floor(cel.width * 2 * scale));
    const h = Math.max(1, Math.floor(cel.height * scale));
    const x0 = left + LEFT_EDGE;
    const y0 = top + BASELINE + 1 - h;
    for (let y = 0; y < h; y++) {
      const sourceY = cel.height - 1 - Math.floor((h - 1 - y) / scale);
      for (let x = 0; x < w; x++) {
        const color = cel.pixels[sourceY * cel.width + Math.floor(x / (2 * scale))]!;
        if (color !== cel.transparentColor) surface[(y0 + y) * width + x0 + x] = color;
      }
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  // Native colours followed by the checkerboard and guides.
  const palette = [...colourTableForProfile(profile), ...PREVIEW_EXTRA];
  for (let i = 0; i < surface.length; i++) rgb.set(palette[surface[i]!]!, i * 3);
  return {
    png: encodePngAutoRgb(width, height, rgb),
    caption: `View ${num}: ${frames.length} of ${totalFrames} cels, rendered from compiled bytes. ${view.description ? `Description: ${view.description.slice(0, 120)}. ` : ""}Tiles left to right, top to bottom: ${frames
      .map(({ loop, cel }) => {
        const { width, height } = view.loops[loop]!.cels[cel]!;
        return `L${loop} C${cel} (${width}x${height})`;
      })
      .join(
        ", ",
      )}. ${directionGuide}${animationGuide}Tiles use one scale with AGI pixels twice as wide as tall. The guides mark the fixed left origin and baseline. Checkerboard is transparency. Inspect silhouette, colors, mirrored directions and animation consistency; revise only specific defects.`,
    width,
    height,
    frames: frames.length,
    totalFrames,
  };
}
