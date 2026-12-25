/** Cheap, offline measurements of reference art. */
import { EGA_RGB } from "../../src/picture/png.ts";
import { nearestEgaIndex } from "../../src/view/sheet.ts";

/** Scores are measurements for comparing saved images; human review assesses the scene. */
export function scoreImageStyle(
  width: number,
  height: number,
  rgba: Uint8Array,
  palette: readonly (readonly [number, number, number])[] = EGA_RGB,
) {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    rgba.length !== width * height * 4
  )
    throw new Error("Image dimensions must match its RGBA pixels.");
  const indices = new Uint8Array(width * height);
  let distance = 0,
    opaque = 0;
  for (let pixel = 0; pixel < indices.length; pixel++) {
    const offset = pixel * 4;
    if (rgba[offset + 3]! < 128) {
      indices[pixel] = 16;
      continue;
    }
    const colour = nearestEgaIndex(rgba[offset]!, rgba[offset + 1]!, rgba[offset + 2]!, palette);
    indices[pixel] = colour;
    const ega = palette[colour]!;
    distance += Math.sqrt(
      (rgba[offset]! - ega[0]) ** 2 +
        (rgba[offset + 1]! - ega[1]) ** 2 +
        (rgba[offset + 2]! - ega[2]) ** 2,
    );
    opaque++;
  }
  const seen = new Uint8Array(indices.length);
  const pending: number[] = [];
  let flatRegions = 0,
    isolated = 0;
  for (let pixel = 0; pixel < indices.length; pixel++) {
    if (seen[pixel] || indices[pixel] === 16) continue;
    flatRegions++;
    seen[pixel] = 1;
    pending.push(pixel);
    let size = 0;
    while (pending.length) {
      const current = pending.pop()!;
      size++;
      const x = current % width;
      for (const neighbour of [
        x > 0 ? current - 1 : -1,
        x + 1 < width ? current + 1 : -1,
        current - width,
        current + width,
      ]) {
        if (
          neighbour < 0 ||
          neighbour >= indices.length ||
          seen[neighbour] ||
          indices[neighbour] !== indices[current]
        )
          continue;
        seen[neighbour] = 1;
        pending.push(neighbour);
      }
    }
    if (size === 1) isolated++;
  }
  return {
    egaDistance: opaque ? distance / opaque : 0,
    flatRegions,
    traceCleanliness: opaque ? 1 - isolated / opaque : 1,
  };
}
