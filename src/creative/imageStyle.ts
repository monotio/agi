/** Target-specific instructions for reference art. */
import { EGA_RGB } from "../picture/png.ts";
import { nearestEgaIndex } from "../view/sheet.ts";

/** Exact hex values of the 16-colour Sierra EGA palette for models that honour hex constraints. */
const EGA_PALETTE_HEX =
  "#000000, #0000AA, #00AA00, #00AAAA, #AA0000, #AA00AA, #AA5500, #AAAAAA, #555555, #5555FF, #55FF55, #55FFFF, #FF5555, #FF55FF, #FFFF55, #FFFFFF";
const VIEW_DRAWING_STYLE = `Draw a small VIEW cel for a 1987 Sierra AGI game using only the 16 EGA colours (${EGA_PALETTE_HEX}), bold flat filled shapes, crisp #000000 outlines and hard pixel edges with zero gradients or anti-aliasing. Keep the figure's size and foot baseline consistent across poses. Leave lettering, ground planes and UI out of the art.`;

export const SIERRA_IMAGE_STYLE: Readonly<Record<"picture" | "view", string>> = {
  picture: `Draw a 1987 Sierra AGI background using only the 16 EGA colours (${EGA_PALETTE_HEX}). Build the whole scene from fewer than 60 large flat solid-colour polygonal shapes with crisp #000000 outlines around major objects so it converts cleanly to 160x168 vectors. Keep gradients, anti-aliasing, dithering, hatching, fine textures and tiny foliage or brick grain out of the art. Use wide framing for the AGI screen's 2:1 pixel aspect, a clear horizon, distinct ground contact lines on standing objects and an open walkable lower area. Leave people, lettering and UI out of the scene.`,
  view: `${VIEW_DRAWING_STYLE} Use a transparent background.`,
};

/**
 * Second-pass prompt that converts a generated room illustration into a
 * pixel-aligned 2.5D depth map for deriving Sierra AGI priority bands and
 * ground-contact walls.
 */
export const SIERRA_DEPTH_MAP_PROMPT = [
  "Convert the provided adventure game background into a pixel-aligned 2.5D depth map for Sierra AGI priority bands.",
  "Keep the exact same framing, camera perspective and pixel positions for every object, structure, tree and horizon as the input image.",
  "Use pure grayscale only with sharp hard edges and zero blur or labels:",
  "- Far sky and distant background behind the walkable area: #000000.",
  "- Walkable flat ground plane (all grass, floors, carpets and dirt paths treated as one flat surface): a uniform horizontal-band vertical gradient that depends only on Y position, from #383838 at the horizon to #DCDCDC at the bottom edge. Ignore surface colour differences on the floor so paths and tiles blend smoothly into the same depth gradient.",
  "- Standing 3D vertical objects (trees, pillars, furniture, buildings, walls): fill each standing object's entire silhouette from top to its ground-contact base with one solid flat uniform gray matching the ground gradient where its base touches the floor.",
].join("\n");

/** Describe the model's square-pixel sheet before native VIEW conversion. */
export function viewCelSheetPrompt(
  intent: string,
  cels: number,
  transparent: boolean,
  layout: "strip" | "four_direction" = "strip",
): string {
  const arrangement =
    layout === "four_direction"
      ? `Divide the entire landscape canvas evenly into exactly 3 rows and ${cels} columns. Row 1 shows the character in right-facing profile. Row 2 shows the front, facing the camera. Row 3 shows the back, facing away. The left loop will mirror row 1. Put a neutral standing pose in the first column of every row and walking strides in any remaining columns. Keep the character, costume, palette and body proportions consistent across directions. Center each figure inside its cell with generous empty gutters and one foot baseline per row. Leave grid lines and labels out of the sheet.`
      : cels <= 1
        ? "Draw one centred figure with generous empty margin around it."
        : `Arrange exactly ${cels} separate sequential animation poses in one horizontal row from left to right with generous empty space between figures so poses never touch, identical proportions and every foot aligned on one horizontal baseline.`;
  const bg = transparent
    ? "Use a true transparent background (alpha channel) with no ground shadow."
    : "Use one solid flat background colour unused by the figure, with no ground shadow.";
  return `${VIEW_DRAWING_STYLE}\n${arrangement} Draw at natural proportions in square pixels. ${bg}\n\nDraw this: ${intent}`;
}

export function imageStylePrompt(
  target: "picture" | "view",
  intent: string,
  enabled = true,
): string {
  return enabled ? `${SIERRA_IMAGE_STYLE[target]}\n\nDraw this: ${intent}` : intent;
}
/** Keep the original image intact; display the tracing copy in the game's palette. */
export function snapImageToEga(
  rgba: Uint8Array,
  palette: readonly (readonly [number, number, number])[] = EGA_RGB,
): Uint8Array {
  const pixels = new Uint8Array(rgba);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    if (pixels[offset + 3]! < 128) continue;
    const colour =
      palette[nearestEgaIndex(pixels[offset]!, pixels[offset + 1]!, pixels[offset + 2]!, palette)]!;
    pixels.set(colour, offset);
  }
  return pixels;
}
