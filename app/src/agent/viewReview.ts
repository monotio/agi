import { encodePngRgba } from "../../../src/creative/composite.ts";
import type { ColourTable } from "../../../src/runtime/colourTables.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import { parseView, type AgiView, type ViewCel } from "../../../src/view/view.ts";
import { bytesToBase64 } from "../../../src/crypto.ts";
import { celRgba } from "../render/palette.ts";

export interface ViewReviewSide {
  status: "ready" | "missing" | "unreadable";
  loops: AgiView["loops"];
}

export function readViewReviewSide(
  read: () => Uint8Array | null | undefined,
  profile: AgiProfile,
): ViewReviewSide {
  try {
    const bytes = read();
    if (bytes === null) return { status: "missing", loops: [] };
    if (bytes) return { status: "ready", loops: parseView(bytes, profile).loops };
  } catch {
    // Keep an unreadable side from hiding the other side of the comparison.
  }
  return { status: "unreadable", loops: [] };
}

interface ViewReviewLoop {
  before: readonly ViewCel[] | undefined;
  after: readonly ViewCel[] | undefined;
  changed: boolean;
  width: number;
  height: number;
}

function sameCel(before: ViewCel, after: ViewCel): boolean {
  if (before.width !== after.width || before.height !== after.height) return false;
  return before.pixels.every((pixel, index) => {
    const next = after.pixels[index];
    return pixel === before.transparentColor
      ? next === after.transparentColor
      : pixel === next && next !== after.transparentColor;
  });
}

export function viewReviewLoops(
  before: ViewReviewSide | undefined,
  after: ViewReviewSide,
): ViewReviewLoop[] {
  const count = Math.max(before?.loops.length ?? 0, after.loops.length);
  const compare =
    before !== undefined && before.status !== "unreadable" && after.status !== "unreadable";
  return Array.from({ length: count }, (_, index) => {
    const earlier = before?.loops[index]?.cels;
    const later = after.loops[index]?.cels;
    let width = 0;
    let height = 0;
    for (const cels of [earlier, later]) {
      for (const cel of cels ?? []) {
        width = Math.max(width, cel.width);
        height = Math.max(height, cel.height);
      }
    }
    const changed =
      compare &&
      (earlier?.length !== later?.length ||
        (earlier?.some((cel, celIndex) => !sameCel(cel, later![celIndex]!)) ?? false));
    return { before: earlier, after: later, changed, width, height };
  });
}

export function stepViewReviewCel(index: number, count: number, direction: -1 | 1): number {
  return count ? (index + direction + count) % count : 0;
}

/** Stage art keeps every logical pixel. Thumbnails sample at their own small size. */
export function viewReviewCelImage(cel: ViewCel, palette: ColourTable, thumbnail = false): string {
  if (!cel.width || !cel.height) return "";
  const scale = thumbnail ? Math.min(1, 16 / cel.width, 24 / cel.height) : 1;
  const width = Math.max(1, Math.round(cel.width * scale));
  const height = Math.max(1, Math.round(cel.height * scale));
  let pixels = cel.pixels;
  if (scale < 1) {
    pixels = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const row = Math.floor((y * cel.height) / height) * cel.width;
      for (let x = 0; x < width; x++) {
        pixels[y * width + x] = cel.pixels[row + Math.floor((x * cel.width) / width)]!;
      }
    }
  }
  const rgba = new Uint8ClampedArray(width * height * 4);
  celRgba({ pixels, transparent: cel.transparentColor }, rgba, undefined, palette);
  return `data:image/png;base64,${bytesToBase64(encodePngRgba(width, height, new Uint8Array(rgba.buffer)))}`;
}
