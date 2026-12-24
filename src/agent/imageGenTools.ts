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
import { detectImageBackground } from "../creative/imageOperations.ts";
import { prepareGeneratedView } from "../view/preparation.ts";
import { buildView, type BuildLoopInput, type BuildViewInput } from "../view/view.ts";
import { mirrorPixels, openViewDocument } from "../view/viewDocument.ts";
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
const MAX_PRIORITY_TAIL_CHARS = 3_000;
type AgentImageQuality = "low" | "medium" | "high";

/** Extract the `# Priority` source tail (ending in `end`), capped for inline tool feedback. */
function prioritySourceTail(source: string): string | null {
  const start = source.indexOf("# Priority");
  if (start === -1) return null;
  const section = source.slice(start);
  if (section.length <= MAX_PRIORITY_TAIL_CHARS) return section;
  const headerEnd = section.indexOf("\n");
  const header = headerEnd === -1 ? "# Priority and control plane" : section.slice(0, headerEnd);
  const note = "# (earlier priority lines omitted; use read_picture for full source)";
  const budget = Math.max(64, MAX_PRIORITY_TAIL_CHARS - header.length - note.length - 4);
  const lines = (headerEnd === -1 ? "" : section.slice(headerEnd + 1)).split("\n");
  const kept: string[] = [];
  let used = 0;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    const cost = kept.length > 0 ? line.length + 1 : line.length;
    if (used + cost > budget) {
      if (kept.length === 0) kept.push(line.slice(-budget));
      break;
    }
    kept.push(line);
    used += cost;
  }
  kept.reverse();
  return `${header}\n${note}\n${kept.join("\n")}`;
}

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
  /** `error` is for the model; `notice` tells the creator why there is no picture. */
  | { readonly ok: false; readonly error: string; readonly notice?: string };

function imageFailure(outcome: AgentImageGenerateOutcome & { ok: false }): AgentToolResult {
  return {
    success: false,
    error: outcome.error,
    ...(outcome.notice ? { details: { imageNotice: outcome.notice } } : {}),
  };
}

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
      "Generate a flat-colour 16-EGA-colour room illustration with the configured image model, optionally run a pixel-aligned Priority pass (`includePriority: true`) to derive Sierra AGI Priority bands (5..14) and ground-contact walls (pri 0), vectorize into authentic AGI PICTURE `room` bytecode and editable source, and return the 960x168 comparison image, metrics and revision. Use `includePriority: true` for rooms with standing foreground items (trees, pillars, furniture, buildings) and `false` for flat title cards or plain backgrounds. Follow up with `edit_source` to add triggers (pri 2), water (pri 3) or exit openings. Use it only when the request says image generation is configured.",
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
      'Generate 16-colour EGA artwork for VIEW `num` and return a compiled contact sheet, cel dimensions and revision. Prefer `layout: "four_direction"` with `cels: 4` for a walking actor: one sheet writes right, mirrored left, front and back loops together with cel 0 standing. The default `strip` writes one loop or a static prop and can mirror a side loop with `mirrorOppositeLoop: true`. Reserve generate_view_art for actors and organic creatures; use `write_view` for tiny geometric props. All poses share a scale at AGI\'s 2:1 pixel aspect. Use `replace: false` to preserve other loops. Follow up with `edit_cels` for concrete pixel defects. Use it only when the request says image generation is configured.',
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
        layout: {
          type: ["string", "null"],
          enum: ["strip", "four_direction", null],
          description:
            "Null defaults to strip. A four_direction sheet writes loops 0–3 together from one 1536x1024 image.",
        },
        cels: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description: "Number of cels per loop (1 for a static prop, 4 for a walk cycle).",
        },
        height: {
          type: ["integer", "null"],
          minimum: 4,
          maximum: 96,
          description:
            "Target logical height in AGI pixels. Null defaults to 28 for four-direction sheets and animated strips, and 20 for a single-cel strip.",
        },
        loop: {
          type: ["integer", "null"],
          minimum: 0,
          maximum: 254,
          description:
            "Loop index for a strip. Null defaults to 0. Use null or 0 for four_direction.",
        },
        replace: {
          type: "boolean",
          description:
            "When true, replaces the whole VIEW. When false, preserves the description and artwork in other loops.",
        },
        mirrorOppositeLoop: {
          type: "boolean",
          description:
            "For a strip, mirrors loop 0 or 1 to its opposite. Four-direction sheets always mirror loop 0 to loop 1.",
        },
        transparent: {
          type: "boolean",
          description:
            "True requests alpha or keys the background colour on opaque-only models. False keeps the source background inside the artwork bounds.",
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
        "layout",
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
  if (!visualOutcome.ok) return imageFailure(visualOutcome);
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
  const priorityTail = prioritySourceTail(vectorized.source);
  const tailBlock = priorityTail ? `\nPriority source tail:\n${priorityTail}` : "";
  return {
    success: true,
    message: `Picture ${room} generated with ${generator.model} and vectorized (${vectorized.bytes.length} bytes, ${vectorized.commandCount} commands).\n${metricsLine}\n${feedback.join("\n")}${tailBlock}\nInspect the attached comparison image; use edit_source (expectedRevision: "${revision}") for any triggers, water, exits or wall adjustments.`,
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
  const layout = args["layout"] ?? "strip";
  if (layout !== "strip" && layout !== "four_direction") {
    return { success: false, error: "Choose strip or four_direction for layout, or use null." };
  }
  const fourDirection = layout === "four_direction";
  if (fourDirection && targetLoop !== 0) {
    return {
      success: false,
      error: "Four-direction sheets write loops 0–3. Set loop to null or 0.",
    };
  }
  const mirrorOpposite = args["mirrorOppositeLoop"] === true;
  if (!fourDirection && mirrorOpposite && targetLoop > 1) {
    return {
      success: false,
      error: `mirrorOppositeLoop requires loop 0 or 1 for strips. Set mirrorOppositeLoop to false to write loop ${targetLoop} on its own.`,
    };
  }
  const targetHeight =
    typeof args["height"] === "number" && Number.isInteger(args["height"])
      ? args["height"]
      : fourDirection || celCount > 1
        ? 28
        : 20;
  const replace = args["replace"] === true;
  const transparent = args["transparent"] !== false;
  const quality = parseQuality(args["quality"]);
  const requestTransparent = transparent && generator.supportsTransparency;
  const baseRevision = resourceCacheHint(session.container.getResource("view", num));

  const outcome = await generator.generate({
    toolName: "generate_view_art",
    kind: "generate",
    role: fourDirection || celCount > 1 ? "character" : "object",
    prompt: viewCelSheetPrompt(intent, celCount, requestTransparent, layout),
    size: fourDirection || celCount > 1 ? "1536x1024" : "1024x1024",
    quality,
    transparent: requestTransparent,
  });
  if (!outcome.ok) return imageFailure(outcome);
  const sheet = outcome.image;
  if (
    !Number.isInteger(sheet.width) ||
    sheet.width < 1 ||
    !Number.isInteger(sheet.height) ||
    sheet.height < 1 ||
    sheet.rgba.length !== sheet.width * sheet.height * 4
  ) {
    return {
      success: false,
      error: `View ${num} returned invalid image sheet dimensions or RGBA pixels.`,
    };
  }
  const existingBytes = session.container.getResource("view", num);
  if (resourceCacheHint(existingBytes) !== baseRevision) {
    return {
      success: false,
      error: `View ${num} changed during image generation. Read the current VIEW before trying again.`,
    };
  }

  let prepared;
  try {
    prepared = prepareGeneratedView(
      sheet,
      {
        rows: fourDirection ? 3 : 1,
        columns: celCount,
        targetHeight,
        background: detectImageBackground(sheet),
        transparent,
        paletteId: colourIdForProfile(session.profile),
        palette: colourTableForProfile(session.profile),
      },
      session.profile,
    );
  } catch (error) {
    return {
      success: false,
      error: `View ${num} cel preparation failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const updatedLoops = new Map<number, BuildLoopInput>();
  if (fourDirection) {
    prepared.input.loops.forEach((loop, index) => updatedLoops.set(index, loop));
  } else if (mirrorOpposite && targetLoop === 1) {
    // Store the reverse in loop 0 so the generated left-facing pose displays
    // in loop 1 without a forward mirror reference.
    const cels = prepared.input.loops[0]!.cels!.map((cel) => ({
      ...cel,
      pixels: mirrorPixels(Uint8Array.from(cel.pixels), cel.width, cel.height),
    }));
    updatedLoops.set(0, { cels });
    updatedLoops.set(1, { mirrorLoop: 0 });
  } else {
    updatedLoops.set(targetLoop, prepared.input.loops[0]!);
    if (mirrorOpposite) updatedLoops.set(1, { mirrorLoop: 0 });
  }

  let spec: BuildViewInput;
  let payload: Uint8Array;
  try {
    const source = replace ? undefined : session.sources.views.get(num);
    const decoded =
      !replace && existingBytes ? openViewDocument(existingBytes, session.profile) : undefined;
    const existingCount = source?.loops.length ?? decoded?.loops.length ?? 0;
    const loopCount = Math.max(existingCount, Math.max(...updatedLoops.keys()) + 1);
    const loops = Array.from({ length: loopCount }, (_, index): BuildLoopInput => {
      const update = updatedLoops.get(index);
      if (update) return update;
      const old = source?.loops[index];
      if (old && (typeof old.mirrorLoop !== "number" || !updatedLoops.has(old.mirrorLoop)))
        return old;
      const displayed = decoded?.loops[index];
      if (!displayed) {
        if (old) throw new RangeError(`Existing loop ${index} is missing from the compiled VIEW.`);
        return { cels: [{ width: 1, height: 1, transparentColor: 0, pixels: [0] }] };
      }
      // An untouched native alias can be authored as a mirror when all its
      // cels face the opposite way from the loop it shares.
      const alias = displayed.alias;
      if (!source && alias !== null && !updatedLoops.has(alias)) {
        const owner = decoded!.loops[alias]!;
        if (displayed.cels.every((cel, c) => cel.mirrored !== owner.cels[c]!.mirrored))
          return { mirrorLoop: alias };
      }
      // Keep the displayed facing when the loop's original source is replaced.
      return {
        cels: displayed.cels.map(({ width, height, transparent, pixels }) => ({
          width,
          height,
          transparentColor: transparent,
          pixels,
        })),
      };
    });
    const description = source?.description ?? decoded?.description;
    spec = {
      loops: loops.map(({ cels, mirrorLoop }) => ({
        cels:
          cels?.map(({ width, height, transparentColor, mirror, pixels }) => ({
            width,
            height,
            transparentColor,
            mirror,
            pixels: [...pixels],
          })) ?? cels,
        mirrorLoop,
      })),
      ...(description !== undefined ? { description } : {}),
    };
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
  const revision = resourceCacheHint(payload);
  const warnings = viewSourceWarnings(spec);
  try {
    session.container.putResource("view", num, payload);
  } catch (error) {
    return {
      success: false,
      error: `View ${num} could not be saved: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  session.sources.views.set(num, spec);
  const loopNumbers = [...updatedLoops.keys()];
  const scope =
    loopNumbers.length === 1
      ? `loop ${loopNumbers[0]} has ${celCount} cels`
      : `loops ${loopNumbers[0]}–${loopNumbers.at(-1)} have ${celCount} cels each`;

  return {
    success: true,
    message: `View ${num} generated with ${generator.model} (${spec.loops.length} loops, ${scope}, ${payload.length} bytes). Inspect the attached contact sheet; use edit_cels (expectedRevision: "${revision}") only for concrete pixel defects.${warnings.length ? ` ${warnings.join(" ")}` : ""}`,
    images: [{ png, caption }],
    details: {
      view: num,
      model: generator.model,
      bytes: payload.length,
      loops: spec.loops.length,
      loop: targetLoop,
      celCount,
      layout,
      updatedLoops: loopNumbers,
      revision,
      preview,
      writtenResources: [{ kind: "view", num }],
      ...(warnings.length ? { warnings } : {}),
    },
  };
}
