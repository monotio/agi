/**
 * Deterministic raster-to-AGI vector picture and 2.5D depth-to-priority compiler.
 *
 * Converts a 16-colour flat-region image (and optional pixel-aligned grayscale
 * depth map) into authentic Sierra AGI 2.936 vector picture commands (`vis`,
 * `pri`, `rel`, `line`, `fill`, `end`) using the Boundary + Interior-Fill
 * construction:
 *   1. For every value `c != bg` (`15` for visual, `4` for priority), collect
 *      boundary pixels `B(c)` that touch at least one 4-neighbour `!= c`.
 *      Boundary sets for distinct values are disjoint.
 *   2. Chain `B(c)` along cardinal and 45-degree straight runs (which AGI's
 *      integer line rasterizer visits pixel-for-pixel) using compact `rel`
 *      deltas (`dx` in `-6..7`, `dy` in `-7..7` — `dx = -7` would emit bytes
 *      `0xF0..0xFF`, which AGI's picture decoder reads as opcodes!) and `line`.
 *   3. Emit one `fill x,y` seed per 4-connected interior pocket `I(c)`. Because
 *      every pixel of `I(c)` is completely enclosed by `B(c)`, fills never leak
 *      and every rendered pixel matches the cleaned 160x168 plane exactly.
 *
 * Zero platform dependencies; runs in browser, Web Worker and Node.
 */
import { SCREEN_HEIGHT as H, SCREEN_WIDTH as W } from "../types.ts";
import { EGA_RGB } from "./png.ts";
import { compilePictureSource } from "./source.ts";
import { DEFAULT_V2_PROFILE, type AgiProfile } from "../runtime/profile.ts";
import { nearestEgaIndex } from "../view/sheet.ts";

/** Target compiled PIC size budget before progressive despeckling kicks in. */
const TARGET_VECTOR_BYTES = 24_000;
/** Hard AGI picture resource cap enforced by pictureTools. */
const MAX_VECTOR_BYTES = 60_000;

export interface DepthOccluderSummary {
  readonly priority: number;
  readonly baseY: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  readonly pixels: number;
}

export interface VectorizePictureOptions {
  readonly profile?: AgiProfile;
  /** Minimum connected region area before merging speckles (default 5). */
  readonly minArea?: number;
  /** Soft byte budget; noisy rasters progressively despeckle to fit (default 24000). */
  readonly targetBytes?: number;
  /** Hard byte limit (default 60000). */
  readonly maxBytes?: number;
}

export interface VectorizedPictureResult {
  readonly source: string;
  readonly bytes: Uint8Array;
  readonly commandCount: number;
  readonly visualRegions: number;
  readonly priorityRegions: number;
  readonly despeckleMinArea: number;
}

/** Downsample an RGBA bitmap to 160x168 EGA indices (2:1 cell aspect cover fit, 3x3 mode filter). */
export function downsampleRgbaToEga(
  width: number,
  height: number,
  rgba: Uint8Array,
  palette: readonly (readonly [number, number, number])[] = EGA_RGB,
): Uint8Array {
  if (width < 1 || height < 1 || rgba.length !== width * height * 4)
    throw new Error("Image dimensions must match its RGBA pixels.");
  const factor = Math.max((W * 2) / width, H / height);
  const grid = new Uint8Array(W * H);
  const counts = new Uint8Array(16);
  for (let y = 0; y < H; y++) {
    const cy = height / 2 + (y + 0.5 - H / 2) / factor;
    for (let x = 0; x < W; x++) {
      const cx = width / 2 + ((x + 0.5 - W / 2) * 2) / factor;
      counts.fill(0);
      let best = 0;
      let bestCount = -1;
      for (let oy = -1; oy <= 1; oy++) {
        const sy = Math.max(0, Math.min(height - 1, Math.floor(cy + oy * (0.6 / factor))));
        for (let ox = -1; ox <= 1; ox++) {
          const sx = Math.max(0, Math.min(width - 1, Math.floor(cx + ox * (1.2 / factor))));
          const off = (sy * width + sx) * 4;
          const idx = nearestEgaIndex(rgba[off]!, rgba[off + 1]!, rgba[off + 2]!, palette);
          const next = counts[idx]! + 1;
          counts[idx] = next;
          if (next > bestCount) {
            bestCount = next;
            best = idx;
          }
        }
      }
      grid[y * W + x] = best;
    }
  }
  return grid;
}

/** Downsample a pixel-aligned depth bitmap to 160x168 luma (0..255) using the same 2:1 cover fit. */
export function downsampleDepthToLuma(width: number, height: number, rgba: Uint8Array): Uint8Array {
  if (width < 1 || height < 1 || rgba.length !== width * height * 4)
    throw new Error("Depth image dimensions must match its RGBA pixels.");
  const factor = Math.max((W * 2) / width, H / height);
  const depth = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = Math.max(
      0,
      Math.min(height - 1, Math.floor(height / 2 + (y + 0.5 - H / 2) / factor)),
    );
    for (let x = 0; x < W; x++) {
      const sx = Math.max(
        0,
        Math.min(width - 1, Math.floor(width / 2 + ((x + 0.5 - W / 2) * 2) / factor)),
      );
      const off = (sy * width + sx) * 4;
      depth[y * W + x] = Math.round(
        0.299 * rgba[off]! + 0.587 * rgba[off + 1]! + 0.114 * rgba[off + 2]!,
      );
    }
  }
  return depth;
}

/** Merge 4-connected regions smaller than `minArea` into their most frequent 4-neighbour value. */
export function despecklePlane(
  grid: Uint8Array,
  minArea: number,
  preserveValues?: ReadonlySet<number>,
): Uint8Array {
  const out = new Uint8Array(grid);
  if (minArea <= 1) return out;
  const seen = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  const counts = new Int32Array(16);
  for (let i = 0; i < W * H; i++) {
    if (seen[i]) continue;
    const value = out[i]!;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    seen[i] = 1;
    while (head < tail) {
      const p = queue[head++]!;
      const x = p % W;
      const y = (p - x) / W;
      if (x > 0 && !seen[p - 1] && out[p - 1] === value) {
        seen[p - 1] = 1;
        queue[tail++] = p - 1;
      }
      if (x + 1 < W && !seen[p + 1] && out[p + 1] === value) {
        seen[p + 1] = 1;
        queue[tail++] = p + 1;
      }
      if (y > 0 && !seen[p - W] && out[p - W] === value) {
        seen[p - W] = 1;
        queue[tail++] = p - W;
      }
      if (y + 1 < H && !seen[p + W] && out[p + W] === value) {
        seen[p + W] = 1;
        queue[tail++] = p + W;
      }
    }
    if (tail >= minArea || preserveValues?.has(value)) continue;
    counts.fill(0);
    let bestValue = -1;
    let bestCount = 0;
    for (let k = 0; k < tail; k++) {
      const p = queue[k]!;
      const x = p % W;
      const y = (p - x) / W;
      const neighbours = [
        x > 0 ? p - 1 : -1,
        x + 1 < W ? p + 1 : -1,
        y > 0 ? p - W : -1,
        y + 1 < H ? p + W : -1,
      ];
      for (const n of neighbours) {
        if (n >= 0 && out[n] !== value) {
          const nv = out[n]!;
          const next = counts[nv]! + 1;
          counts[nv] = next;
          if (next > bestCount) {
            bestCount = next;
            bestValue = nv;
          }
        }
      }
    }
    if (bestValue >= 0) {
      for (let k = 0; k < tail; k++) out[queue[k]!] = bestValue;
    }
  }
  return out;
}

/** Exact Sierra AGI priority band for a standing object whose base touches `baseY`. */
export function agiPriorityBandForBaseY(baseY: number, priorityBase = 48): number {
  const clampedBase = Math.max(0, Math.min(H - 1, Math.round(priorityBase)));
  if (baseY < clampedBase) return 4;
  const span = H - clampedBase;
  if (span <= 0) return 14;
  // Standard AGI formula: base=48 -> 12-row bands from 5 at y=48..59 up to 14 at y=156..167.
  return Math.min(14, 5 + Math.floor(((baseY - clampedBase) * 10) / span));
}

/**
 * Derive an authentic 160x168 Sierra AGI priority + control (`pri 0` wall) plane
 * from a pixel-aligned 2.5D depth map.
 *
 * - Fits the smooth floor depth gradient across the lower half.
 * - Seeds elevated standing 3D occluders (`depth > floorAt(y) + 20`), clusters
 *   them by uniform depth, and grows downward strictly within each cluster's
 *   column span `[minX - 2, maxX + 2]` so horizontal floor bands never bleed
 *   sideways across open ground.
 * - Assigns each occluder's exact AGI priority band (`5..14`) from its ground
 *   contact row `maxY`, paints a 2-row `pri 0` wall along its footprint, and
 *   draws a `pri 0` horizon wall where sky (`< 20`) meets open ground (`pri 4`).
 */
export function derivePriorityFromDepth(
  depth: Uint8Array,
  options?: { readonly priorityBase?: number },
): { readonly priority: Uint8Array; readonly occluders: readonly DepthOccluderSummary[] } {
  if (depth.length !== W * H) throw new Error("Depth plane must be 160x168.");
  const priorityBase = options?.priorityBase ?? 48;
  const pri = new Uint8Array(W * H).fill(4);

  // 1. Fit linear floor depth from 25th percentile of non-sky pixels on rows y=55%..99%.
  const samples: { y: number; d: number }[] = [];
  for (let y = Math.floor(H * 0.55); y < H; y++) {
    const vals: number[] = [];
    for (let x = 0; x < W; x++) {
      const d = depth[y * W + x]!;
      if (d >= 20) vals.push(d);
    }
    if (vals.length >= W * 0.4) {
      vals.sort((a, b) => a - b);
      samples.push({ y, d: vals[Math.floor(vals.length * 0.25)]! });
    }
  }
  if (samples.length < 4) {
    // No recognizable walkable ground gradient (e.g., flat background or pure sky).
    return { priority: pri, occluders: [] };
  }
  let sumY = 0;
  let sumD = 0;
  let sumYY = 0;
  let sumYD = 0;
  for (const s of samples) {
    sumY += s.y;
    sumD += s.d;
    sumYY += s.y * s.y;
    sumYD += s.y * s.d;
  }
  const n = samples.length;
  const denom = n * sumYY - sumY * sumY || 1;
  const slope = (n * sumYD - sumY * sumD) / denom;
  const intercept = (sumD - slope * sumY) / n;

  // Guard the very bottom 15% with row-wise 45th percentile so slight nonlinear
  // floor brightening near y=167 stays walkable pri 4.
  const floorRow = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    let f = slope * y + intercept;
    if (y >= Math.floor(H * 0.85)) {
      const vals: number[] = [];
      for (let x = 0; x < W; x++) {
        const d = depth[y * W + x]!;
        if (d >= 20) vals.push(d);
      }
      if (vals.length >= W * 0.5) {
        vals.sort((a, b) => a - b);
        f = Math.max(f, vals[Math.floor(vals.length * 0.45)]!);
      }
    }
    floorRow[y] = Math.max(20, f);
  }

  // 2. Seed standing occluders clearly closer (brighter) than the floor at their row.
  const seedOcc = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const threshold = floorRow[y]! + 20;
    for (let x = 0; x < W; x++) {
      const d = depth[y * W + x]!;
      if (d >= 25 && d > threshold) seedOcc[y * W + x] = 1;
    }
  }

  // 3. Cluster seed occluders by flat depth, then grow downward strictly within
  //    the cluster's horizontal span [minX - 2, maxX + 2] to capture bases cleanly.
  const seen = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  const compSet = new Uint8Array(W * H);
  const growQ = new Int32Array(W * H);
  const components: {
    pixels: number[];
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    medianD: number;
  }[] = [];

  for (let i = 0; i < W * H; i++) {
    if (!seedOcc[i] || seen[i]) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    seen[i] = 1;
    let sumC = depth[i]!;
    let seedMinX = i % W;
    let seedMaxX = seedMinX;
    while (head < tail) {
      const p = queue[head++]!;
      const x = p % W;
      const y = (p - x) / W;
      if (x < seedMinX) seedMinX = x;
      if (x > seedMaxX) seedMaxX = x;
      const meanD = sumC / tail;
      const neighbours = [
        x > 0 ? p - 1 : -1,
        x + 1 < W ? p + 1 : -1,
        y > 0 ? p - W : -1,
        y + 1 < H ? p + W : -1,
      ];
      for (const nb of neighbours) {
        if (nb >= 0 && seedOcc[nb] && !seen[nb] && Math.abs(depth[nb]! - meanD) <= 14) {
          seen[nb] = 1;
          queue[tail++] = nb;
          sumC += depth[nb]!;
        }
      }
    }
    if (tail < 60) continue;

    const ds = Array.from(queue.subarray(0, tail))
      .map((p) => depth[p]!)
      .sort((a, b) => a - b);
    const medianD = ds[Math.floor(ds.length / 2)]!;
    const maxAllowedY =
      slope > 0.1 ? Math.min(H - 1, Math.round((medianD - intercept) / slope) + 1) : H - 1;
    const minCol = Math.max(0, seedMinX - 2);
    const maxCol = Math.min(W - 1, seedMaxX + 2);

    let gh = 0;
    let gt = 0;
    for (let k = 0; k < tail; k++) {
      const p = queue[k]!;
      compSet[p] = 1;
      growQ[gt++] = p;
    }
    while (gh < gt) {
      const p = growQ[gh++]!;
      const x = p % W;
      const y = (p - x) / W;
      const neighbours = [x > minCol ? p - 1 : -1, x < maxCol ? p + 1 : -1, y + 1 < H ? p + W : -1];
      for (const nb of neighbours) {
        if (nb < 0 || compSet[nb] || seen[nb]) continue;
        const ny = (nb - (nb % W)) / W;
        if (ny > maxAllowedY) continue;
        if (Math.abs(depth[nb]! - medianD) <= 4 && depth[nb]! >= floorRow[ny]! - 6) {
          compSet[nb] = 1;
          seen[nb] = 1;
          growQ[gt++] = nb;
        }
      }
    }
    let minX = W;
    let maxX = 0;
    let minY = H;
    let maxY = 0;
    for (let k = 0; k < gt; k++) {
      const p = growQ[k]!;
      compSet[p] = 0;
      const x = p % W;
      const y = (p - x) / W;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    if (gt >= 80 && maxY - minY >= 12) {
      components.push({
        pixels: Array.from(growQ.subarray(0, gt)),
        minX,
        maxX,
        minY,
        maxY,
        medianD,
      });
    }
  }

  // Paint far-to-near so closer occluders win any touching boundary pixel.
  components.sort((a, b) => a.maxY - b.maxY || a.medianD - b.medianD);
  const occluders: DepthOccluderSummary[] = [];
  const colBottom = new Int16Array(W);
  for (const comp of components) {
    const pBand = agiPriorityBandForBaseY(comp.maxY, priorityBase);
    for (const p of comp.pixels) pri[p] = pBand;
    // Draw a 2-row control wall (pri 0) along the ground-contact footprint.
    colBottom.fill(-1);
    for (const p of comp.pixels) {
      const x = p % W;
      const y = (p - x) / W;
      if (y > colBottom[x]!) colBottom[x] = y;
    }
    for (let x = comp.minX; x <= comp.maxX; x++) {
      const by = colBottom[x]!;
      if (by >= comp.maxY - 6 && by >= 0) {
        pri[by * W + x] = 0;
        if (by > 0 && pri[(by - 1) * W + x] === pBand) pri[(by - 1) * W + x] = 0;
      }
    }
    occluders.push({
      priority: pBand,
      baseY: comp.maxY,
      minX: comp.minX,
      maxX: comp.maxX,
      minY: comp.minY,
      maxY: comp.maxY,
      pixels: comp.pixels.length,
    });
  }

  // 4. Add a 1-pixel horizon control wall (pri 0) where sky (< 20) meets open walkable ground.
  for (let x = 0; x < W; x++) {
    for (let y = 1; y < H; y++) {
      const cur = y * W + x;
      const above = (y - 1) * W + x;
      if (depth[above]! < 20 && depth[cur]! >= 20 && pri[cur] === 4) {
        pri[cur] = 0;
        break;
      }
    }
  }

  return { priority: despecklePlane(pri, 4, new Set([0])), occluders };
}

/**
 * Sierra AGI `rel` (`0xF7`) packs signed-magnitude `dx` in the high nibble:
 * `dx = -7` sets bits `7..4` to `0xF`, which the picture decoder reads as an
 * opcode (`0xF0..0xFF`) and terminates the `rel` command early. Keeping `dx`
 * in `-6..7` guarantees every delta byte stays `< 0xF0`.
 */
function canEncodeRelDelta(dx: number, dy: number): boolean {
  return dx >= -6 && dx <= 7 && dy >= -7 && dy <= 7;
}

const CHAIN_DIRS = [
  [1, 0],
  [0, 1],
  [-1, 0],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
] as const;

/** Encode one 160x168 plane (`vis` over bg 15, or `pri` over bg 4) into zero-diff AGI commands. */
function encodePlaneToAgiLines(
  grid: Uint8Array,
  bg: number,
  mode: "vis" | "pri",
): { readonly lines: readonly string[]; readonly regions: number } {
  const lines: string[] = [
    mode === "vis" ? "# Visual plane" : "# Priority and control plane",
    mode === "vis" ? "pri off" : "vis off",
  ];
  const isBoundary = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const c = grid[i]!;
      if (c === bg) continue;
      if (
        (x > 0 && grid[i - 1] !== c) ||
        (x + 1 < W && grid[i + 1] !== c) ||
        (y > 0 && grid[i - W] !== c) ||
        (y + 1 < H && grid[i + W] !== c)
      )
        isBoundary[i] = 1;
    }
  }

  const visited = new Uint8Array(W * H);
  for (let c = 0; c < 16; c++) {
    if (c === bg) continue;
    const cmds: string[] = [];
    for (let y0 = 0; y0 < H; y0++) {
      for (let x0 = 0; x0 < W; x0++) {
        const start = y0 * W + x0;
        if (!isBoundary[start] || grid[start] !== c || visited[start]) continue;
        const pts: [number, number][] = [[x0, y0]];
        visited[start] = 1;
        let cx = x0;
        let cy = y0;
        let lastDx = 0;
        let lastDy = 0;
        while (true) {
          let bestDir: readonly [number, number] | null = null;
          if (lastDx !== 0 || lastDy !== 0) {
            const nx = cx + lastDx;
            const ny = cy + lastDy;
            if (nx >= 0 && nx < W && ny >= 0 && ny < H) {
              const ni = ny * W + nx;
              if (isBoundary[ni] && grid[ni] === c && !visited[ni]) bestDir = [lastDx, lastDy];
            }
          }
          if (!bestDir) {
            for (const d of CHAIN_DIRS) {
              const nx = cx + d[0];
              const ny = cy + d[1];
              if (nx >= 0 && nx < W && ny >= 0 && ny < H) {
                const ni = ny * W + nx;
                if (isBoundary[ni] && grid[ni] === c && !visited[ni]) {
                  bestDir = d;
                  break;
                }
              }
            }
          }
          if (!bestDir) break;
          cx += bestDir[0];
          cy += bestDir[1];
          visited[cy * W + cx] = 1;
          if (pts.length >= 2 && bestDir[0] === lastDx && bestDir[1] === lastDy) {
            pts[pts.length - 1] = [cx, cy];
          } else {
            pts.push([cx, cy]);
          }
          lastDx = bestDir[0];
          lastDy = bestDir[1];
        }

        let idx = 0;
        while (idx < pts.length) {
          if (idx === pts.length - 1) {
            cmds.push(`line ${pts[idx]![0]},${pts[idx]![1]}`);
            break;
          }
          const sx = pts[idx]![0];
          const sy = pts[idx]![1];
          const dx0 = pts[idx + 1]![0] - sx;
          const dy0 = pts[idx + 1]![1] - sy;
          if (canEncodeRelDelta(dx0, dy0)) {
            const deltas: string[] = [];
            let k = idx;
            while (k + 1 < pts.length) {
              const dx = pts[k + 1]![0] - pts[k]![0];
              const dy = pts[k + 1]![1] - pts[k]![1];
              if (!canEncodeRelDelta(dx, dy)) break;
              deltas.push(`${dx},${dy}`);
              k++;
            }
            cmds.push(`rel ${sx},${sy} ${deltas.join(" ")}`);
            if (k === pts.length - 1) break;
            idx = k;
          } else {
            const absPts: string[] = [`${sx},${sy}`];
            let k = idx;
            while (k + 1 < pts.length) {
              const dx = pts[k + 1]![0] - pts[k]![0];
              const dy = pts[k + 1]![1] - pts[k]![1];
              if (absPts.length > 1 && canEncodeRelDelta(dx, dy)) break;
              absPts.push(`${pts[k + 1]![0]},${pts[k + 1]![1]}`);
              k++;
            }
            cmds.push(`line ${absPts.join(" ")}`);
            if (k === pts.length - 1) break;
            idx = k;
          }
        }
      }
    }
    if (cmds.length > 0) {
      lines.push(`${mode} ${c}`);
      lines.push(...cmds);
    }
  }

  // Pass 2: One fill seed per 4-connected interior pocket.
  const seenInt = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  const seedsByColor = new Map<number, string[]>();
  let regions = 0;
  for (let i = 0; i < W * H; i++) {
    if (isBoundary[i] || seenInt[i]) continue;
    const c = grid[i]!;
    if (c === bg) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    seenInt[i] = 1;
    while (head < tail) {
      const p = queue[head++]!;
      const x = p % W;
      const y = (p - x) / W;
      if (x > 0 && !isBoundary[p - 1] && !seenInt[p - 1] && grid[p - 1] === c) {
        seenInt[p - 1] = 1;
        queue[tail++] = p - 1;
      }
      if (x + 1 < W && !isBoundary[p + 1] && !seenInt[p + 1] && grid[p + 1] === c) {
        seenInt[p + 1] = 1;
        queue[tail++] = p + 1;
      }
      if (y > 0 && !isBoundary[p - W] && !seenInt[p - W] && grid[p - W] === c) {
        seenInt[p - W] = 1;
        queue[tail++] = p - W;
      }
      if (y + 1 < H && !isBoundary[p + W] && !seenInt[p + W] && grid[p + W] === c) {
        seenInt[p + W] = 1;
        queue[tail++] = p + W;
      }
    }
    const seed = queue[0]!;
    const sx = seed % W;
    const sy = (seed - sx) / W;
    const list = seedsByColor.get(c) ?? [];
    list.push(`${sx},${sy}`);
    seedsByColor.set(c, list);
    regions++;
  }

  for (const [c, seeds] of seedsByColor) {
    lines.push(`${mode} ${c}`);
    lines.push(`fill ${seeds.join(" ")}`);
  }

  return { lines, regions };
}

/**
 * Compile a 160x168 EGA visual plane (and optional 160x168 priority plane)
 * into editable Sierra AGI picture source and compiled PIC bytecode.
 * Progressively despeckles noisy inputs if needed to stay within `targetBytes`.
 */
export function vectorizePicturePlanes(
  visual: Uint8Array,
  priority?: Uint8Array,
  options?: VectorizePictureOptions,
): VectorizedPictureResult {
  if (visual.length !== W * H) throw new Error("Visual plane must be 160x168.");
  if (priority !== undefined && priority.length !== W * H)
    throw new Error("Priority plane must be 160x168.");
  const profile = options?.profile ?? DEFAULT_V2_PROFILE;
  const startMinArea = options?.minArea ?? 5;
  const targetBytes = options?.targetBytes ?? TARGET_VECTOR_BYTES;
  const maxBytes = options?.maxBytes ?? MAX_VECTOR_BYTES;

  const attempts = [startMinArea, Math.max(startMinArea, 12), Math.max(startMinArea, 24), 48];
  let best: VectorizedPictureResult | undefined;
  const tried = new Set<number>();

  for (const minArea of attempts) {
    if (tried.has(minArea)) continue;
    tried.add(minArea);
    const cleanVisual = despecklePlane(visual, minArea);
    const visEnc = encodePlaneToAgiLines(cleanVisual, 15, "vis");
    const priEnc = priority ? encodePlaneToAgiLines(priority, 4, "pri") : undefined;
    const source = [...visEnc.lines, ...(priEnc ? priEnc.lines : []), "end"].join("\n");
    const compiled = compilePictureSource(source, { profile });
    const candidate: VectorizedPictureResult = {
      source,
      bytes: compiled.bytes,
      commandCount: compiled.commandCount,
      visualRegions: visEnc.regions,
      priorityRegions: priEnc?.regions ?? 0,
      despeckleMinArea: minArea,
    };
    best = candidate;
    if (compiled.bytes.length <= targetBytes) break;
  }

  if (!best || best.bytes.length > maxBytes) {
    throw new Error(
      `Vectorized picture is ${best?.bytes.length ?? 0} bytes, over the ${maxBytes}-byte limit. Simplify the scene prompt and try again.`,
    );
  }
  return best;
}
