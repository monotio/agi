/**
 * Autonomous image-generation authoring tools (`generate_picture_art` and
 * `generate_view_art`) driven by an injected platform `AgentImageGenerator`.
 *
 * Framework-free TypeScript, zero dependencies. Runs in browser, Web Worker
 * and Node; HTTP transport and image decoding are injected by the host.
 */
import { toolDescription, parameterDescriptions } from "../vocabulary.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH, type PictureSurface } from "../types.ts";
import { colourIdForProfile, colourTableForProfile } from "../runtime/colourTables.ts";
import { renderPicture } from "../picture/renderer.ts";
import { computePictureMetrics, DEFAULT_HORIZON } from "../picture/metrics.ts";
import {
  derivePriorityFromDepth,
  downsampleDepthToLuma,
  downsampleRgbaToEga,
  vectorizePicturePlanes,
  type DepthOccluderSummary,
} from "../picture/vectorize.ts";
import {
  imageStylePrompt,
  SIERRA_DEPTH_MAP_PROMPT,
  viewCelSheetPrompt,
} from "../creative/imageStyle.ts";
import {
  detectImageBackground,
  prepareImageCels,
  scaleImageCel,
  suggestImageCels,
  type ImageCel,
} from "../creative/imageOperations.ts";
import type { Rect } from "../creative/catalog.ts";
import { buildView, parseView, type BuildViewInput } from "../view/view.ts";
import { viewSourceWarnings } from "../view/viewSource.ts";
import { resourceCacheHint } from "./authoringState.ts";
import { sourceContextRevision } from "./authoringTools.ts";
import {
  colourGrid,
  formatPriorityDiagnostics,
  PICTURE_COMPARISON_LEGEND,
  pictureComparisonPng,
} from "./pictureFeedback.ts";
import { viewFeedback } from "./viewFeedback.ts";
import type { AgentSessionState, AgentToolResult } from "./agentState.ts";
import type { ToolDefinition } from "./tools.ts";

const MAX_VIEW_BYTES = 65_535;
type AgentImageQuality = "low" | "medium" | "high";

export interface GeneratedImageBitmap {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly encodedBytes: Uint8Array;
  readonly mime: string;
}

export interface AgentImageGenerateRequest {
  readonly toolName: "generate_picture_art" | "generate_view_art";
  readonly kind: "generate" | "variation";
  readonly role: "room" | "character" | "object";
  readonly prompt: string;
  readonly size: "1536x1024" | "1024x1024";
  readonly quality: AgentImageQuality;
  readonly transparent: boolean;
  readonly sourceImage?: { readonly bytes: Uint8Array; readonly mime: string };
}

export type AgentImageGenerateOutcome =
  | { readonly ok: true; readonly image: GeneratedImageBitmap }
  | { readonly ok: false; readonly error: string };

/** Platform-injected image generator used by autonomous authoring tools. */
export interface AgentImageGenerator {
  readonly provider: "gemini" | "openai";
  readonly model: string;
  readonly supportsTransparency: boolean;
  generate(request: AgentImageGenerateRequest): Promise<AgentImageGenerateOutcome>;
}

export const IMAGE_GEN_TOOL_NAMES: readonly string[] = [
  "generate_picture_art",
  "generate_view_art",
];

export const IMAGE_GEN_TOOLS: readonly ToolDefinition[] = [
  {
    name: "generate_picture_art",
    description: toolDescription(
      "generate_picture_art",
      "Generate a flat-colour 16-EGA-colour room illustration with the configured image model, optionally run a pixel-aligned Priority pass (`includePriority: true`) to derive Sierra AGI Priority bands (5..14) and ground-contact walls (pri 0), vectorize into authentic AGI PICTURE `room` bytecode and editable source, and return the 960x168 comparison image, metrics and revision. Use `includePriority: true` for rooms with standing foreground items (trees, pillars, furniture, buildings) and `false` for flat title cards or plain backgrounds. Follow up with `edit_source` to add triggers (pri 2), water (pri 3) or exit openings.",
    ),
    parameters: parameterDescriptions("generate_picture_art", {
      type: "object",
      additionalProperties: false,
      properties: {
        room: {
          type: "integer",
          minimum: 0,
          maximum: 255,
          description: "PICTURE resource number to write.",
        },
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description:
            "Scene description focusing on large bold silhouettes, clear horizon, distinct ground-contact lines and an open walkable lower floor. Sierra 16-colour EGA vector style instructions are applied automatically.",
        },
        includePriority: {
          type: "boolean",
          description:
            "When true, runs a pixel-aligned Priority pass to generate AGI Priority bands (5..14) and ground-contact pri 0 walls automatically. Set false for flat title cards or plain backgrounds.",
        },
        quality: {
          type: ["string", "null"],
          enum: ["low", "medium", "high", null],
          description: "Image generation quality; null defaults to medium.",
        },
        priorityBase: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 167,
          description: "Base row for Priority band 5 (default 48 when null).",
        },
      },
      required: ["room", "prompt", "includePriority", "quality", "priorityBase"],
    }),
  },
  {
    name: "generate_view_art",
    description: toolDescription(
      "generate_view_art",
      "Generate a 16-colour EGA VIEW cel or evenly spaced horizontal animation strip (`cels` 1..8) with native transparency when supported, slice and quantize it into native AGI VIEW `num` cels, write loop `loop` (default 0) and optionally mirror loop 0/1 (`mirrorOppositeLoop: true`), and return the compiled contact sheet, cel dimensions and revision. Prefer `cels: 4` with `mirrorOppositeLoop: true` for side-walking screen objects, set `replace: false` when updating one loop of an existing VIEW (such as ego VIEW 0) so its other loops remain valid, and follow up with `edit_cels` only for concrete pixel defects.",
    ),
    parameters: parameterDescriptions("generate_view_art", {
      type: "object",
      additionalProperties: false,
      properties: {
        num: {
          type: "integer",
          minimum: 0,
          maximum: 255,
          description: "VIEW resource number to create or update.",
        },
        prompt: {
          type: "string",
          minLength: 1,
          maxLength: 2000,
          description:
            "Screen object, prop or animation description with bold EGA colours and silhouette details. Sierra EGA cel-sheet layout and transparency instructions are applied automatically.",
        },
        cels: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description:
            "Number of sequential animation cels in a horizontal strip (1 for a static prop, 4 for a walk cycle).",
        },
        height: {
          type: ["integer", "null"],
          minimum: 4,
          maximum: 96,
          description:
            "Target logical height in AGI pixels (null defaults to 28 for multi-cel VIEWs or 20 for single props).",
        },
        loop: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 254,
          description:
            "Loop index to write (null defaults to 0: right-facing for standard 4-loop screen objects).",
        },
        replace: {
          type: "boolean",
          description:
            "When true, replaces the whole VIEW; when false, preserves other loops and replaces only the target loop.",
        },
        mirrorOppositeLoop: {
          type: "boolean",
          description:
            "When true on loop 0 (or 1), sets loop 1 (or 0) as its AGI mirrored opposite.",
        },
        transparent: {
          type: "boolean",
          description:
            "When true, requests a transparent background (or keys the corner colour on opaque-only models).",
        },
        quality: {
          type: ["string", "null"],
          enum: ["low", "medium", "high", null],
          description: "Image generation quality; null defaults to medium.",
        },
      },
      required: [
        "num",
        "prompt",
        "cels",
        "height",
        "loop",
        "replace",
        "mirrorOppositeLoop",
        "transparent",
        "quality",
      ],
    }),
  },
];

function createPictureSurface(): PictureSurface {
  const surface: PictureSurface = {
    visual: new Uint8Array(SCREEN_WIDTH * SCREEN_HEIGHT),
    priority: new Uint8Array(SCREEN_WIDTH * SCREEN_HEIGHT),
    reset() {
      this.visual.fill(15);
      this.priority.fill(4);
    },
  };
  surface.reset();
  return surface;
}

function parseQuality(value: unknown): AgentImageQuality {
  if (value === "low" || value === "medium" || value === "high") return value;
  return "medium";
}

function tightForegroundBox(
  image: Pick<GeneratedImageBitmap, "width" | "height" | "rgba">,
  bounds: Rect,
  background: readonly [number, number, number] | null,
): Rect | null {
  let left = bounds.x + bounds.width;
  let right = bounds.x - 1;
  let top = bounds.y + bounds.height;
  let bottom = bounds.y - 1;
  for (let y = bounds.y; y < bounds.y + bounds.height; y++) {
    for (let x = bounds.x; x < bounds.x + bounds.width; x++) {
      const off = (y * image.width + x) * 4;
      const opaque =
        image.rgba[off + 3]! >= 128 &&
        (background === null ||
          background.some((c, ch) => Math.abs(image.rgba[off + ch]! - c) > 24));
      if (!opaque) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
    }
  }
  if (right < left || bottom < top) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

function extractFrameRegions(
  image: Pick<GeneratedImageBitmap, "width" | "height" | "rgba">,
  frames: number,
  background: readonly [number, number, number] | null,
): readonly Rect[] {
  const suggested = suggestImageCels(image);
  if (frames === 1) {
    if (suggested.length === 1) return [suggested[0]!.region];
    const boxed = tightForegroundBox(
      image,
      { x: 0, y: 0, width: image.width, height: image.height },
      background,
    );
    return boxed ? [boxed] : [];
  }
  if (suggested.length === frames) return suggested.map((cel) => cel.region);
  // Fallback: equal horizontal strips tightly cropped around each strip's foreground.
  const strips = suggestImageCels(image, frames);
  return strips.map((strip) => tightForegroundBox(image, strip.region, background) ?? strip.region);
}

function flipCelHorizontally(cel: {
  width: number;
  height: number;
  transparentColor: number;
  pixels: number[];
}) {
  const pixels = new Array<number>(cel.pixels.length);
  for (let y = 0; y < cel.height; y++) {
    const row = y * cel.width;
    for (let x = 0; x < cel.width; x++) {
      pixels[row + (cel.width - 1 - x)] = cel.pixels[row + x]!;
    }
  }
  return { ...cel, pixels };
}

export async function executeImageGenTool(
  session: AgentSessionState,
  name: string,
  args: Record<string, unknown>,
  generator: AgentImageGenerator | undefined,
): Promise<AgentToolResult> {
  if (!generator) {
    return {
      success: false,
      error:
        "Image generation is not configured. Add a Google Gemini or OpenAI API key in AI settings → Images, or author the resource directly with write_picture / write_view.",
    };
  }
  if (name === "generate_picture_art") return executeGeneratePictureArt(session, args, generator);
  if (name === "generate_view_art") return executeGenerateViewArt(session, args, generator);
  return { success: false, error: `Unknown image generation tool '${name}'.` };
}

async function executeGeneratePictureArt(
  session: AgentSessionState,
  args: Record<string, unknown>,
  generator: AgentImageGenerator,
): Promise<AgentToolResult> {
  const room = Number(args["room"]);
  if (!Number.isInteger(room) || room < 0 || room > 255) {
    return {
      success: false,
      error: `Invalid room number: ${String(args["room"])}. Must be 0..255.`,
    };
  }
  const intent = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
  if (!intent) return { success: false, error: "Supply a non-empty scene prompt." };
  const includePriority = args["includePriority"] === true;
  const quality = parseQuality(args["quality"]);
  const priorityBase =
    typeof args["priorityBase"] === "number" && Number.isInteger(args["priorityBase"])
      ? args["priorityBase"]
      : 48;

  const visualOutcome = await generator.generate({
    toolName: "generate_picture_art",
    kind: "generate",
    role: "room",
    prompt: imageStylePrompt("picture", intent, true),
    size: "1536x1024",
    quality,
    transparent: false,
  });
  if (!visualOutcome.ok) return { success: false, error: visualOutcome.error };
  const visualImage = visualOutcome.image;

  const palette = colourTableForProfile(session.profile);
  const egaGrid = downsampleRgbaToEga(
    visualImage.width,
    visualImage.height,
    visualImage.rgba,
    palette,
  );

  let priorityGrid: Uint8Array | undefined;
  let occluders: readonly DepthOccluderSummary[] = [];
  const warnings: string[] = [];

  if (includePriority) {
    const depthOutcome = await generator.generate({
      toolName: "generate_picture_art",
      kind: "variation",
      role: "room",
      prompt: SIERRA_DEPTH_MAP_PROMPT,
      size: "1536x1024",
      quality,
      transparent: false,
      sourceImage: { bytes: visualImage.encodedBytes, mime: visualImage.mime },
    });
    if (depthOutcome.ok) {
      const luma = downsampleDepthToLuma(
        depthOutcome.image.width,
        depthOutcome.image.height,
        depthOutcome.image.rgba,
      );
      const derived = derivePriorityFromDepth(luma, { priorityBase });
      priorityGrid = derived.priority;
      occluders = derived.occluders;
    } else {
      warnings.push(
        `Visual picture compiled; Priority pass failed (${depthOutcome.error}), so Priority stayed at 4 — add walls and Priority with edit_source.`,
      );
    }
  }

  let vectorized;
  try {
    vectorized = vectorizePicturePlanes(egaGrid, priorityGrid, { profile: session.profile });
  } catch (error) {
    return {
      success: false,
      error: `Picture ${room} vectorization failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const surface = createPictureSurface();
  renderPicture(vectorized.bytes, surface, { profile: session.profile });
  const metrics = computePictureMetrics(surface, {
    horizon: DEFAULT_HORIZON,
    commandCount: vectorized.commandCount,
  });

  session.container.putResource("picture", room, vectorized.bytes);
  session.sources.pictures.set(room, vectorized.source);
  const round = (session.pictureRounds.get(room) ?? 0) + 1;
  session.pictureRounds.set(room, round);
  const revision = sourceContextRevision(session, "picture", room, vectorized.source);

  const occluderSummary =
    occluders.length > 0
      ? `Priority foreground regions (${occluders.length}): ${occluders
          .map(
            (o) =>
              `pri ${o.priority} (x ${o.minX}..${o.maxX}, y ${o.minY}..${o.maxY}, baseY ${o.baseY})`,
          )
          .join("; ")}.`
      : includePriority
        ? "Priority pass found no standing foreground items; walking floor stayed at pri 4."
        : "Generated visual-only picture (Priority 4 across the surface).";

  const feedback = [
    occluderSummary,
    "Dominant colour per cell, 8x7 (x left→right, y top→bottom):",
    colourGrid(surface.visual),
    formatPriorityDiagnostics(surface.priority),
    ...(warnings.length > 0 ? warnings : []),
  ];

  const metricsLine = `Metrics: ${(metrics.fillCoverage * 100).toFixed(0)}% filled, ${metrics.distinctColors} colours, ${metrics.priorityBands} priority bands, ${(metrics.walkableFraction * 100).toFixed(0)}% walkable.`;
  return {
    success: true,
    message: `Picture ${room} generated with ${generator.model} and vectorized (${vectorized.bytes.length} bytes, ${vectorized.commandCount} commands).\n${metricsLine}\n${feedback.join("\n")}\nInspect the attached comparison image; use edit_source (expectedRevision: "${revision}") for any triggers, water, exits or wall adjustments.`,
    ...(warnings.length > 0 ? { adjustments: warnings } : {}),
    images: [
      {
        png: pictureComparisonPng(surface.visual, surface.priority, undefined, palette),
        caption: `Picture ${room}, 960x168 comparison sheet; each 320x168 panel uses native 2:1 logical-pixel aspect. ${PICTURE_COMPARISON_LEGEND}`,
      },
    ],
    details: {
      room,
      model: generator.model,
      bytes: vectorized.bytes.length,
      commandCount: vectorized.commandCount,
      visualRegions: vectorized.visualRegions,
      priorityRegions: vectorized.priorityRegions,
      occluders,
      fillCoverage: metrics.fillCoverage,
      distinctColors: metrics.distinctColors,
      priorityBands: metrics.priorityBands,
      walkableFraction: metrics.walkableFraction,
      round,
      revision,
      writtenResources: [{ kind: "picture", num: room }],
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  };
}

async function executeGenerateViewArt(
  session: AgentSessionState,
  args: Record<string, unknown>,
  generator: AgentImageGenerator,
): Promise<AgentToolResult> {
  const num = Number(args["num"]);
  if (!Number.isInteger(num) || num < 0 || num > 255) {
    return {
      success: false,
      error: `Invalid view number: ${String(args["num"])}. Must be 0..255.`,
    };
  }
  const intent = typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
  if (!intent) return { success: false, error: "Supply a non-empty VIEW prompt." };
  const celCount = Number(args["cels"]);
  if (!Number.isInteger(celCount) || celCount < 1 || celCount > 8) {
    return { success: false, error: "cels must be an integer 1..8." };
  }
  const targetLoop = args["loop"] === null || args["loop"] === undefined ? 0 : Number(args["loop"]);
  if (!Number.isInteger(targetLoop) || targetLoop < 0 || targetLoop > 254) {
    return { success: false, error: "loop must be an integer 0..254 or null." };
  }
  const targetHeight =
    typeof args["height"] === "number" && Number.isInteger(args["height"])
      ? args["height"]
      : celCount > 1
        ? 28
        : 20;
  const replace = args["replace"] === true;
  const mirrorOpposite = args["mirrorOppositeLoop"] === true;
  const transparent = args["transparent"] !== false;
  const quality = parseQuality(args["quality"]);
  const requestTransparent = transparent && generator.supportsTransparency;

  const outcome = await generator.generate({
    toolName: "generate_view_art",
    kind: "generate",
    role: celCount > 1 ? "character" : "object",
    prompt: viewCelSheetPrompt(intent, celCount, requestTransparent),
    size: celCount > 1 ? "1536x1024" : "1024x1024",
    quality,
    transparent: requestTransparent,
  });
  if (!outcome.ok) return { success: false, error: outcome.error };
  const sheet = outcome.image;

  const background = detectImageBackground(sheet);
  const regions = extractFrameRegions(sheet, celCount, background);
  if (regions.length === 0) {
    return {
      success: false,
      error: `View ${num} generated a blank transparent image with no visible pixels.`,
    };
  }
  const cels: ImageCel[] = regions.map((region) => ({
    region,
    ...scaleImageCel(region, targetHeight),
    loop: 0,
  }));

  let prepared;
  try {
    prepared = prepareImageCels(
      {
        title: `View ${num}`,
        mime: sheet.mime,
        encoded: sheet.encodedBytes,
        width: sheet.width,
        height: sheet.height,
        rgba: sheet.rgba,
      },
      cels,
      session.profile,
      background,
      transparent,
      {
        look: {
          id: colourIdForProfile(session.profile),
          table: colourTableForProfile(session.profile),
        },
      },
    );
  } catch (error) {
    return {
      success: false,
      error: `View ${num} cel preparation failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const generatedCels = prepared.input.loops[0]?.cels ?? [];
  if (generatedCels.length === 0) {
    return {
      success: false,
      error: `View ${num} produced no visible cels from the generated image.`,
    };
  }

  // Merge into existing BuildViewInput when replace=false so Create-mode source sync stays exact.
  const existingSource = !replace ? session.sources.views.get(num) : undefined;
  const existingBytes =
    !replace && existingSource === undefined ? session.container.getResource("view", num) : null;
  const parsedExisting = existingBytes ? parseView(existingBytes, session.profile) : undefined;
  const loops: {
    cels?: { width: number; height: number; transparentColor: number; pixels: number[] }[];
    mirrorLoop?: number;
  }[] =
    existingSource?.loops.map((loop) =>
      typeof loop.mirrorLoop === "number"
        ? { mirrorLoop: loop.mirrorLoop }
        : {
            cels: (loop.cels ?? []).map((cel) => ({
              width: cel.width,
              height: cel.height,
              transparentColor: cel.transparentColor ?? 0,
              pixels: [...cel.pixels],
            })),
          },
    ) ??
    parsedExisting?.loops.map((loop) => ({
      cels: loop.cels.map((cel) => ({
        width: cel.width,
        height: cel.height,
        transparentColor: cel.transparentColor,
        pixels: [...cel.pixels],
      })),
    })) ??
    [];

  while (loops.length <= targetLoop) loops.push({});
  const normalizedCels = generatedCels.map((cel) => ({
    width: cel.width,
    height: cel.height,
    transparentColor: cel.transparentColor ?? 0,
    pixels: [...cel.pixels],
  }));

  if (mirrorOpposite && targetLoop === 1) {
    // Sierra AGI forbids forward mirror references (loop 0 cannot mirror loop 1).
    // Store horizontally flipped cels in loop 0 and mirror loop 1 from loop 0 so
    // loop 1 displays the generated left-facing orientation verbatim!
    loops[0] = { cels: normalizedCels.map(flipCelHorizontally) };
    loops[1] = { mirrorLoop: 0 };
  } else {
    loops[targetLoop] = { cels: normalizedCels };
    if (mirrorOpposite && targetLoop === 0) {
      while (loops.length <= 1) loops.push({});
      loops[1] = { mirrorLoop: 0 };
    }
  }

  // Ensure every non-mirrored loop has at least one cel for valid AGI encoding.
  for (let i = 0; i < loops.length; i++) {
    const entry = loops[i]!;
    if (entry.mirrorLoop === undefined && (!entry.cels || entry.cels.length === 0)) {
      entry.cels = [{ width: 1, height: 1, transparentColor: 0, pixels: [0] }];
    }
  }

  const existingDescription = existingSource?.description ?? parsedExisting?.description;
  const spec: BuildViewInput = {
    loops,
    ...(existingDescription ? { description: existingDescription } : {}),
  };

  let payload: Uint8Array;
  try {
    payload = buildView(spec, session.profile);
  } catch (error) {
    return {
      success: false,
      error: `View ${num} compilation failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (payload.length > MAX_VIEW_BYTES) {
    return {
      success: false,
      error: `View ${num} compiled to ${payload.length} bytes, over the ${MAX_VIEW_BYTES}-byte AGI resource limit. Reduce height or frame count and try again.`,
    };
  }

  const { png, caption, ...preview } = viewFeedback(payload, session.profile, num);
  session.container.putResource("view", num, payload);
  session.sources.views.set(num, spec);
  const revision = resourceCacheHint(payload);
  const warnings = viewSourceWarnings(spec);

  return {
    success: true,
    message: `View ${num} generated with ${generator.model} (${spec.loops.length} loops, loop ${targetLoop} has ${generatedCels.length} cels, ${payload.length} bytes). Inspect the attached contact sheet; use edit_cels (expectedRevision: "${revision}") only for concrete pixel defects.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
    images: [{ png, caption }],
    details: {
      view: num,
      model: generator.model,
      bytes: payload.length,
      loops: spec.loops.length,
      loop: targetLoop,
      celCount: generatedCels.length,
      revision,
      preview,
      writtenResources: [{ kind: "view", num }],
      ...(warnings.length ? { warnings } : {}),
    },
  };
}
