/**
 * Measurements for comparing two pictures: the shape of the command stream, the
 * drawn surfaces, and a source listing that names each drawing element.
 */
import { SCREEN_HEIGHT, SCREEN_WIDTH, type PictureSurface } from "../../src/types.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";
import { groupPictureElements } from "../../src/picture/elements.ts";
import type { PictureMetrics } from "../../src/picture/metrics.ts";
import { disassemblePicture, type PictureSourceOptions } from "../../src/picture/source.ts";

/** Structural summary of a picture command stream (vector-level, not pixels). */
export interface PictureStructure {
  commands: number;
  /** Count per command family. */
  lines: number;
  relLines: number;
  cornerLines: number;
  fills: number;
  /** Individual fill seeds (a `fill` command may carry many). */
  fillSeeds: number;
  plots: number;
  /** Line segments drawn (points minus one per polyline). */
  segments: number;
  visualColours: number[];
  priorityValues: number[];
  /** Fraction of drawing commands issued with both channels enabled. */
  bothChannelsFraction: number;
  /** Fraction of drawing commands issued with only the priority channel enabled. */
  priorityOnlyFraction: number;
  /** Channel-enable sequence, e.g. "vis pri vis vis pri" (first 40 entries). */
  passOrder: string;
  visualEnables: number;
  priorityEnables: number;
}

export function analyzePictureStructure(
  bytes: Uint8Array,
  opts?: PictureSourceOptions,
): PictureStructure {
  const profile = opts?.profile ?? DEFAULT_V2_PROFILE;
  const s: PictureStructure = {
    commands: 0,
    lines: 0,
    relLines: 0,
    cornerLines: 0,
    fills: 0,
    fillSeeds: 0,
    plots: 0,
    segments: 0,
    visualColours: [],
    priorityValues: [],
    bothChannelsFraction: 0,
    priorityOnlyFraction: 0,
    passOrder: "",
    visualEnables: 0,
    priorityEnables: 0,
  };
  const vis = new Set<number>();
  const pri = new Set<number>();
  const passes: string[] = [];
  let visOn = false;
  let priOn = false;
  let drawing = 0;
  let both = 0;
  let priOnly = 0;
  let stipple = false;
  let pos = 0;
  const n = bytes.length;
  const guarded = (i: number): boolean => i < n && bytes[i]! < 0xf0;
  const countDrawing = (): void => {
    drawing++;
    if (visOn && priOn) both++;
    else if (priOn) priOnly++;
  };
  while (pos < n) {
    const cmd = bytes[pos]!;
    pos++;
    if (cmd < 0xf0) continue;
    s.commands++; // `end` counts, matching compilePictureSource().commandCount
    if (cmd === 0xff) break;
    if (cmd > profile.pictureMaxCommand) continue;
    switch (cmd) {
      case 0xf0:
        if (pos < n) vis.add(bytes[pos]! & 0x0f);
        pos++;
        visOn = true;
        passes.push("vis");
        break;
      case 0xf1:
        visOn = false;
        break;
      case 0xf2:
        if (pos < n) pri.add(bytes[pos]! & 0x0f);
        pos++;
        priOn = true;
        passes.push("pri");
        break;
      case 0xf3:
        priOn = false;
        break;
      case 0xf4:
      case 0xf5: {
        s.cornerLines++;
        countDrawing();
        let k = 0;
        while (guarded(pos)) {
          pos++;
          k++;
        }
        s.segments += Math.max(0, k - 2);
        break;
      }
      case 0xf6: {
        s.lines++;
        countDrawing();
        let k = 0;
        while (guarded(pos)) {
          pos++;
          k++;
        }
        s.segments += Math.max(0, (k >> 1) - 1);
        break;
      }
      case 0xf7: {
        s.relLines++;
        countDrawing();
        let k = 0;
        while (guarded(pos)) {
          pos++;
          k++;
        }
        s.segments += Math.max(0, k - 2);
        break;
      }
      case 0xf8: {
        s.fills++;
        countDrawing();
        let k = 0;
        while (guarded(pos)) {
          pos++;
          k++;
        }
        s.fillSeeds += k >> 1;
        break;
      }
      case 0xf9:
        if (pos < n)
          stipple = profile.patternProfile !== "point-2.411" && (bytes[pos]! & 0x20) !== 0;
        pos++;
        break;
      case 0xfa: {
        countDrawing();
        let k = 0;
        while (guarded(pos)) {
          pos++;
          k++;
        }
        s.plots += stipple ? Math.floor(k / 3) : k >> 1;
        break;
      }
      default:
        break;
    }
  }
  s.visualColours = [...vis].sort((a, b) => a - b);
  s.priorityValues = [...pri].sort((a, b) => a - b);
  s.bothChannelsFraction = drawing === 0 ? 0 : both / drawing;
  s.priorityOnlyFraction = drawing === 0 ? 0 : priOnly / drawing;
  s.passOrder = passes.slice(0, 40).join(" ");
  s.visualEnables = passes.filter((p) => p === "vis").length;
  s.priorityEnables = passes.length - s.visualEnables;
  return s;
}

/** Vector-level comparison: candidate minus reference per count, plus set overlaps. */
export interface StructureComparison {
  deltas: Record<string, number>;
  /** Jaccard overlap of visual colour sets and priority value sets. */
  visualColourOverlap: number;
  priorityValueOverlap: number;
}

function jaccard(a: readonly number[], b: readonly number[]): number {
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  const union = sa.size + sb.size - inter;
  return union === 0 ? 1 : inter / union;
}

export function comparePictureStructure(
  reference: PictureStructure,
  candidate: PictureStructure,
): StructureComparison {
  const keys = [
    "commands",
    "lines",
    "relLines",
    "cornerLines",
    "fills",
    "fillSeeds",
    "plots",
    "segments",
    "bothChannelsFraction",
    "priorityOnlyFraction",
  ] as const;
  const deltas: Record<string, number> = {};
  for (const k of keys) deltas[k] = candidate[k] - reference[k];
  return {
    deltas,
    visualColourOverlap: jaccard(reference.visualColours, candidate.visualColours),
    priorityValueOverlap: jaccard(reference.priorityValues, candidate.priorityValues),
  };
}

/** Total-variation distance between two palette histograms: 0 (identical) .. 1 (disjoint). */
export function histogramDistance(a: readonly number[], b: readonly number[]): number {
  let sum = 0;
  for (let i = 0; i < 16; i++) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
  return sum / 2;
}

export interface MetricsComparison {
  /** candidate - reference for each scalar metric. */
  deltas: Record<string, number>;
  histogramDistance: number;
  /** Fraction of cells whose visual colour matches exactly (position-sensitive). */
  pixelAgreement: number;
}

export function comparePictureMetrics(
  reference: PictureMetrics,
  candidate: PictureMetrics,
  surfaces?: {
    reference: Pick<PictureSurface, "visual">;
    candidate: Pick<PictureSurface, "visual">;
  },
): MetricsComparison {
  const keys: (keyof PictureMetrics)[] = [
    "fillCoverage",
    "distinctColors",
    "edgeDensity",
    "regionCount",
    "priorityBandFraction",
    "priorityBands",
    "priorityHorizonSanity",
    "walkableFraction",
    "commandCount",
  ];
  const deltas: Record<string, number> = {};
  for (const k of keys) deltas[k] = (candidate[k] as number) - (reference[k] as number);
  let pixelAgreement = 0;
  if (surfaces) {
    const n = surfaces.reference.visual.length;
    let same = 0;
    for (let i = 0; i < n; i++)
      if (surfaces.reference.visual[i] === surfaces.candidate.visual[i]) same++;
    pixelAgreement = n === 0 ? 0 : same / n;
  }
  return {
    deltas,
    histogramDistance: histogramDistance(reference.paletteHistogram, candidate.paletteHistogram),
    pixelAgreement,
  };
}

/**
 * Disassemble a picture and annotate it with its drawing elements
 * (`groupPictureElements`). Output is the plain disassembly plus comments:
 * a header `# element N: lines a-b, c-d  bbox x0-x1 y0-y1  colours 6,2` per
 * element (line numbers of the annotated text, usable with `copy`) and a
 * `# --- element N` marker before each range. Compiling the annotated text
 * yields the identical byte stream.
 */
export function annotatePictureSource(bytes: Uint8Array, opts?: PictureSourceOptions): string {
  const profile = opts?.profile ?? DEFAULT_V2_PROFILE;
  const source = disassemblePicture(bytes, { profile });
  const { lines, elementOf, count, pixels, boxes } = groupPictureElements(source, { profile });
  const srcLines = lines.slice();
  if (srcLines[srcLines.length - 1] === "") srcLines.pop();
  const n = srcLines.length;
  const W = SCREEN_WIDTH;
  const H = SCREEN_HEIGHT;

  // Runs of consecutive lines per element -> output line numbers (headers + markers included).
  const runs: { id: number; from: number; to: number }[] = [];
  for (let k = 0; k < n; k++) {
    const id = elementOf[k]!;
    const last = runs[runs.length - 1];
    if (last && last.id === id && last.to === k - 1) last.to = k;
    else runs.push({ id, from: k, to: k });
  }
  const body: string[] = [];
  const ranges = new Map<number, string[]>();
  const info = new Map<
    number,
    { x0: number; y0: number; x1: number; y1: number; colours: Set<number> }
  >();
  let colour = -1; // runs cover every line in order
  for (const run of runs) {
    if (run.id > 0) body.push(`# --- element ${run.id}`);
    const start = count + body.length + 1;
    for (let k = run.from; k <= run.to; k++) {
      const vis = /^vis (\d+)/i.exec(srcLines[k]!);
      if (vis) colour = Number(vis[1]) & 0x0f;
      body.push(srcLines[k]!);
      if (run.id === 0) continue;
      const rec = info.get(run.id) ?? { x0: W, y0: H, x1: -1, y1: -1, colours: new Set<number>() };
      const b = boxes[k];
      if (b) {
        rec.x0 = Math.min(rec.x0, b.x0);
        rec.y0 = Math.min(rec.y0, b.y0);
        rec.x1 = Math.max(rec.x1, b.x1);
        rec.y1 = Math.max(rec.y1, b.y1);
      }
      if (pixels[k]!.length > 0 && colour >= 0) rec.colours.add(colour);
      info.set(run.id, rec);
    }
    if (run.id > 0) {
      const end = count + body.length;
      const list = ranges.get(run.id) ?? [];
      list.push(`${start}-${end}`);
      ranges.set(run.id, list);
    }
  }
  const header: string[] = [];
  for (let id = 1; id <= count; id++) {
    const rec = info.get(id)!;
    const colours = [...rec.colours].sort((a, b) => a - b).join(",");
    header.push(
      `# element ${id}: lines ${ranges.get(id)!.join(", ")}  bbox x${rec.x0}-${rec.x1} y${rec.y0}-${rec.y1}  colours ${colours}`,
    );
  }
  return [...header, ...body].join("\n") + "\n";
}
