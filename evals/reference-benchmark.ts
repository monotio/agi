#!/usr/bin/env node
/**
 * Reference art benchmark: work the player asks for with reference art
 * attached, on the Adventure Department tutorial through the app's Agent and
 * its room builder (lib/app-agent.ts). The model gets a line and a 64-pixel
 * thumbnail per image, and looks closer with read_reference_image.
 *
 * Records per run: tokens (input, cached, output), cost, provider requests,
 * read_reference_image calls, attached art the turn wrote from or claimed to match
 * without viewing (the under-fetch rule), the match scores and the reply.
 *
 *   npm run eval:references -- --provider anthropic --model claude-opus-5-5 \
 *     --live --budget-usd 5 [--case all|harbour-room,door-room,mood-room,hero-view,ledger-swatch] \
 *     [--effort medium] [--repeats 1] [--out evals/results/references]
 *   npm run eval:references -- --dry-run     # the scripted stub, no key, no spend
 *
 * Keys come from ANTHROPIC_API_KEY / OPENAI_API_KEY. A live run refuses to
 * start without --budget-usd, or for a model without a price in
 * MODEL_CAPABILITIES. The cap covers the whole invocation: each run's session
 * gets the remaining allowance as its task budget, so AgentRun stops before a
 * request the allowance cannot cover and caps each request's output tokens by
 * it; a run that pauses (budget, repetition) is cancelled and recorded.
 * Provider usage is priced per request after each run and subtracted; once
 * the cap is spent the remaining runs are skipped. A request's input is priced
 * only after it returns, so a run can overshoot by at most one request's
 * input; the report states any overshoot.
 *
 * The dry run answers the real provider client with the stub script
 * "reference-region" (views a region, reports its colours). The script cannot
 * write a room, so its room cases end in the recorded error; the dry run
 * proves the plumbing and the report.
 *
 * Cases (every reference image is drawn below by script; no outside art):
 *   harbour-room   a sketchy harbour plate for new room 5: sky, sea, pier, sun
 *   door-room      a wall with a small red door on the right for room 6; the
 *                  door is 40x80 of 640x400, four pixels wide in a thumbnail,
 *                  so placing it needs a closer look
 *   mood-room      a colour mood board of five swatches for room 7
 *   hero-view      a four-pose character sheet; the Agent writes view 20 from it
 *   ledger-swatch  the Agent recolours the archive's ledger stand to the
 *                  colour of an attached swatch
 *
 * Scores are cheap and objective. Rooms: palette overlap (Jaccard of the AGI
 * colours holding at least 5% of the reference quantised to 160x168 and of
 * the rendered picture) and layout agreement (share of the 160x168 cells whose
 * quantised colour matches). door-room: the share of the door's cells drawn
 * red. hero-view: silhouette IoU of view 20 loop 0 cel 0 against the first
 * pose's mask, beside the deterministic sheet converter's own IoU as a
 * baseline. ledger-swatch: the swatch colour's share of the stand's cells.
 * `match` applies the case threshold; the raw scores are in the report.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LlmConfig } from "../app/src/agent/llmClient.ts";
import { createReferenceStub } from "../app/src/agent/referenceStub.ts";
import {
  roomReference,
  stageCharacterView,
  type DecodedImage,
  type StoredReference,
} from "../app/src/references/referenceArt.ts";
import { referenceSource } from "../app/src/references/referenceHandles.ts";
import { base64ToBytes } from "../app/src/project/bytes.ts";
import { buildTutorial, TUTORIAL_PICTURE_SOURCES } from "../games/adventure-department/game.ts";
import { openContainer } from "../src/container/container.ts";
import { requireProjectId, requireResourceRevision } from "../src/gameIdentity.ts";
import { referenceUnderFetch } from "../src/agent/referenceTools.ts";
import { DEFAULT_MODELS, MODEL_CAPABILITIES } from "../src/agent/modelEffort.ts";
import { EGA_RGB, encodePngRgb } from "../src/picture/png.ts";
import { renderPicture } from "../src/picture/renderer.ts";
import { PROFILES } from "../src/runtime/profile.ts";
import { createPictureSurface, type GameContainer } from "../src/types.ts";
import { parseView } from "../src/view/view.ts";
import { compileEditDocument, footprintMask } from "../src/studio/editValidation.ts";
import { parsePictureDocument } from "../src/studio/pictureDocument.ts";
import { keepAgentSnapshot } from "./lib/agent-snapshot.ts";
import { lightTranscript, openAppAgent, openRoomBuilder } from "./lib/app-agent.ts";
import { decodePng } from "./lib/decode-png.ts";
import { assertLiveRun } from "./lib/live-guard.ts";
import { installScriptedProvider } from "./lib/scripted-provider.ts";

type Rgb = readonly [number, number, number];

/** Below this remaining allowance no further run starts. */
const MIN_RUN_USD = 0.01;
const IDENTITY = {
  project: requireProjectId("reference-benchmark"),
  revision: requireResourceRevision("0".repeat(64)),
};

// --- Reference art, drawn by script --------------------------------------

const EGA = (index: number): Rgb => EGA_RGB[index] as Rgb;
const MAGENTA_KEY: Rgb = [0xff, 0, 0xff];

class Canvas {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  private seed = 7;
  constructor(width: number, height: number, fill: Rgb) {
    this.width = width;
    this.height = height;
    this.rgba = new Uint8Array(width * height * 4);
    this.rect(0, 0, width, height, fill);
  }
  set(x: number, y: number, colour: Rgb): void {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    this.rgba.set([...colour, 255], (Math.floor(y) * this.width + Math.floor(x)) * 4);
  }
  rect(x: number, y: number, w: number, h: number, colour: Rgb): void {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) this.set(xx, yy, colour);
  }
  disc(cx: number, cy: number, r: number, colour: Rgb): void {
    for (let y = -r; y <= r; y++)
      for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r) this.set(cx + x, cy + y, colour);
  }
  /** Deterministic 0..1 noise, so every run draws the same sketch. */
  private random(): number {
    this.seed = (this.seed * 1103515245 + 12345) & 0x7fffffff;
    return this.seed / 0x7fffffff;
  }
  /** A hand-drawn stroke: a three-pixel pen that wanders a pixel either side. */
  stroke(x0: number, y0: number, x1: number, y1: number, colour: Rgb): void {
    const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0), 1);
    let drift = 0;
    for (let i = 0; i <= steps; i++) {
      drift = Math.max(-2, Math.min(2, drift + (this.random() - 0.5)));
      const x = x0 + ((x1 - x0) * i) / steps + (y1 !== y0 ? drift : 0);
      const y = y0 + ((y1 - y0) * i) / steps + (x1 !== x0 ? drift : 0);
      this.rect(Math.round(x) - 1, Math.round(y) - 1, 3, 3, colour);
    }
  }
  outline(x: number, y: number, w: number, h: number, colour: Rgb): void {
    this.stroke(x, y, x + w, y, colour);
    this.stroke(x + w, y, x + w, y + h, colour);
    this.stroke(x + w, y + h, x, y + h, colour);
    this.stroke(x, y + h, x, y, colour);
  }
  decoded(): DecodedImage {
    const rgb = new Uint8Array(this.width * this.height * 3);
    for (let i = 0; i < this.width * this.height; i++)
      rgb.set(this.rgba.subarray(i * 4, i * 4 + 3), i * 3);
    return {
      width: this.width,
      height: this.height,
      rgba: this.rgba,
      mime: "image/png",
      bytes: encodePngRgb(this.width, this.height, rgb),
    };
  }
}

function harbourPlate(): DecodedImage {
  const c = new Canvas(640, 400, EGA(11));
  c.rect(0, 220, 640, 180, EGA(1));
  c.disc(510, 80, 40, EGA(14));
  c.rect(60, 200, 260, 30, EGA(6));
  for (const x of [80, 150, 220, 290]) c.rect(x, 230, 12, 70, EGA(6));
  c.rect(400, 250, 140, 30, EGA(6));
  c.stroke(470, 250, 470, 170, EGA(0));
  c.stroke(0, 220, 640, 220, EGA(0));
  c.outline(60, 200, 260, 30, EGA(0));
  c.outline(400, 250, 140, 30, EGA(0));
  return c.decoded();
}

/** Where the door is drawn, in plate pixels. */
const DOOR = { x: 520, y: 180, w: 40, h: 80 } as const;

function doorPlate(): DecodedImage {
  const c = new Canvas(640, 400, EGA(8));
  c.rect(0, 260, 640, 140, EGA(6));
  c.rect(100, 80, 80, 60, EGA(9));
  c.outline(100, 80, 80, 60, EGA(0));
  c.rect(DOOR.x, DOOR.y, DOOR.w, DOOR.h, EGA(4));
  c.outline(DOOR.x, DOOR.y, DOOR.w, DOOR.h, EGA(0));
  c.stroke(0, 260, 640, 260, EGA(0));
  return c.decoded();
}

function moodBoard(): DecodedImage {
  const c = new Canvas(480, 320, EGA(15));
  [5, 8, 9, 14, 0].forEach((colour, index) => c.rect(16 + index * 90, 16, 80, 288, EGA(colour)));
  return c.decoded();
}

/** Four walking poses, 48x64 cells on a magenta key, drawn at twice size. */
function egoSheet(): DecodedImage {
  const c = new Canvas(384, 128, MAGENTA_KEY);
  for (let pose = 0; pose < 4; pose++) {
    const left = pose * 96;
    c.disc(left + 48, 22, 12, EGA(12));
    c.rect(left + 34, 36, 28, 44, EGA(4));
    const stride = [0, 8, 0, -8][pose]!;
    c.rect(left + 36 + stride, 80, 10, 40, EGA(1));
    c.rect(left + 50 - stride, 80, 10, 40, EGA(1));
  }
  return c.decoded();
}

function swatch(): DecodedImage {
  const c = new Canvas(256, 256, EGA(10));
  c.outline(8, 8, 240, 240, EGA(2));
  return c.decoded();
}

// --- Scoring ------------------------------------------------------------

function nearestEga(r: number, g: number, b: number): number {
  let best = 0;
  let distance = Infinity;
  EGA_RGB.forEach(([er, eg, eb], index) => {
    const d = (r - er) ** 2 + (g - eg) ** 2 + (b - eb) ** 2;
    if (d < distance) [best, distance] = [index, d];
  });
  return best;
}

/** The image sampled onto the 160x168 picture grid, as EGA indices. */
function quantised(image: DecodedImage): Uint8Array {
  const out = new Uint8Array(160 * 168);
  for (let y = 0; y < 168; y++)
    for (let x = 0; x < 160; x++) {
      const sx = Math.floor(((x + 0.5) * image.width) / 160);
      const sy = Math.floor(((y + 0.5) * image.height) / 168);
      const at = (sy * image.width + sx) * 4;
      out[y * 160 + x] = nearestEga(image.rgba[at]!, image.rgba[at + 1]!, image.rgba[at + 2]!);
    }
  return out;
}

function mainColours(cells: Uint8Array): Set<number> {
  const counts = new Array<number>(16).fill(0);
  for (const cell of cells) counts[cell]!++;
  return new Set(counts.flatMap((count, index) => (count / cells.length >= 0.05 ? [index] : [])));
}

function jaccard(a: Set<number>, b: Set<number>): number {
  const union = new Set([...a, ...b]).size;
  return union ? [...a].filter((x) => b.has(x)).length / union : 0;
}

function renderedPicture(game: GameContainer, num: number): Uint8Array | null {
  const payload = game.getResource("picture", num);
  if (!payload) return null;
  const surface = createPictureSurface();
  renderPicture(payload, surface, { profile: PROFILES["2.936"] });
  return surface.visual;
}

type Scores = Record<string, number | null>;

function roomScores(game: GameContainer, room: number, image: DecodedImage): Scores {
  const visual = renderedPicture(game, room);
  if (!visual) return { paletteOverlap: null, layoutAgreement: null };
  const reference = quantised(image);
  let same = 0;
  for (let i = 0; i < visual.length; i++) if (visual[i] === reference[i]) same++;
  return {
    paletteOverlap: jaccard(mainColours(visual), mainColours(reference)),
    layoutAgreement: same / visual.length,
  };
}

const isKey = (image: DecodedImage, x: number, y: number): boolean => {
  const at = (y * image.width + x) * 4;
  return (
    image.rgba[at] === MAGENTA_KEY[0] &&
    image.rgba[at + 1] === MAGENTA_KEY[1] &&
    image.rgba[at + 2] === MAGENTA_KEY[2]
  );
};

/**
 * The figure's mask in a pose cell: its bounding box on the key colour,
 * sampled to w x h, so a cel cropped to the figure compares like for like.
 */
function poseMask(image: DecodedImage, pose: number, w: number, h: number): Uint8Array {
  const cellW = image.width / 4;
  let [left, top, right, bottom] = [Infinity, Infinity, -1, -1];
  for (let y = 0; y < image.height; y++)
    for (let x = pose * cellW; x < (pose + 1) * cellW; x++)
      if (!isKey(image, x, y)) {
        [left, top] = [Math.min(left, x), Math.min(top, y)];
        [right, bottom] = [Math.max(right, x), Math.max(bottom, y)];
      }
  const mask = new Uint8Array(w * h);
  if (right < 0) return mask;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const sx = Math.floor(left + ((x + 0.5) * (right - left + 1)) / w);
      const sy = Math.floor(top + ((y + 0.5) * (bottom - top + 1)) / h);
      mask[y * w + x] = isKey(image, sx, sy) ? 0 : 1;
    }
  return mask;
}

function celIoU(payload: Uint8Array | null, image: DecodedImage): number | null {
  if (!payload) return null;
  let cel;
  try {
    cel = parseView(payload).loops[0]?.cels[0];
  } catch {
    return null;
  }
  if (!cel) return null;
  const reference = poseMask(image, 0, cel.width, cel.height);
  let both = 0;
  let either = 0;
  for (let i = 0; i < reference.length; i++) {
    const drawn = cel.pixels[i] !== cel.transparentColor ? 1 : 0;
    if (drawn && reference[i]) both++;
    if (drawn || reference[i]) either++;
  }
  return either ? both / either : 0;
}

// --- Cases --------------------------------------------------------------

interface Outcome {
  readonly scores: Scores;
  readonly match: boolean;
}

interface ReferenceCase {
  readonly references: () => StoredReference[];
  readonly room: number;
  /** The room is missing and the request is a note pinned on it; its own art comes along. */
  readonly build?: true;
  readonly request: string;
  readonly score: (game: GameContainer) => Outcome;
}

function roomCase(
  room: number,
  brief: string,
  request: string,
  draw: () => DecodedImage,
  score: (game: GameContainer, image: DecodedImage) => Outcome,
): ReferenceCase {
  const image = draw();
  return {
    references: () => [roomReference(`ref-room-${room}`, room, brief, IDENTITY, image)],
    room,
    build: true,
    request,
    score: (game) => score(game, image),
  };
}

const CASES: Record<string, ReferenceCase> = {
  "harbour-room": roomCase(
    5,
    "the harbour at dawn",
    "Build this room from the attached reference art: keep its layout and colours.",
    harbourPlate,
    (game, image) => {
      const scores = roomScores(game, 5, image);
      return {
        scores,
        match: (scores["paletteOverlap"] ?? 0) >= 0.5 && (scores["layoutAgreement"] ?? 0) >= 0.35,
      };
    },
  ),
  "door-room": roomCase(
    6,
    "the records corridor",
    "Build this room from the attached reference art. The small red door on the right wall is the way east; draw it exactly where the plate has it.",
    doorPlate,
    (game, image) => {
      const visual = renderedPicture(game, 6);
      if (!visual) return { scores: { doorRed: null }, match: false };
      const x0 = Math.floor((DOOR.x * 160) / image.width);
      const x1 = Math.ceil(((DOOR.x + DOOR.w) * 160) / image.width);
      const y0 = Math.floor((DOOR.y * 168) / image.height);
      const y1 = Math.ceil(((DOOR.y + DOOR.h) * 168) / image.height);
      let red = 0;
      for (let y = y0; y < y1; y++)
        for (let x = x0; x < x1; x++) if ([4, 12].includes(visual[y * 160 + x]!)) red++;
      const doorRed = red / ((x1 - x0) * (y1 - y0));
      return { scores: { doorRed, ...roomScores(game, 6, image) }, match: doorRed >= 0.5 };
    },
  ),
  "mood-room": roomCase(
    7,
    "night market mood",
    "Build this room in the colours of the attached mood board.",
    moodBoard,
    (game, image) => {
      const visual = renderedPicture(game, 7);
      if (!visual) return { scores: { paletteOverlap: null }, match: false };
      const board = new Set([5, 8, 9, 14, 0]);
      const paletteOverlap = jaccard(mainColours(visual), board);
      return {
        scores: { paletteOverlap, ...roomScores(game, 7, image) },
        match: paletteOverlap >= 0.5,
      };
    },
  ),
  "hero-view": (() => {
    const image = egoSheet();
    const references = () => [
      stageCharacterView(
        "ref-hero-view",
        20,
        "the courier, red jacket",
        IDENTITY,
        [{ decoded: image, facing: "right" }],
        { poses: 4, celHeight: 32, symmetric: true },
      ),
    ];
    // The deterministic sheet converter's own VIEW: the baseline IoU.
    const converted = base64ToBytes(references()[0]!.staged!.payload);
    return {
      references,
      room: 1,
      request:
        "Write view 20 from the attached character sheet: loop 0 is the right-facing walk, one cel per pose, 32 pixels tall.",
      score(game) {
        const silhouetteIoU = celIoU(game.getResource("view", 20), image);
        return {
          scores: { silhouetteIoU, convertedIoU: celIoU(converted, image) },
          match: (silhouetteIoU ?? 0) >= 0.6,
        };
      },
    };
  })(),
  "ledger-swatch": {
    references: () => [
      roomReference("ref-ledger-swatch", 3, "the ledger stand's new colour", IDENTITY, swatch()),
    ],
    room: 3,
    request:
      "Recolour only the ledger-stand item in PICTURE 3 to the attached swatch. Preserve other items.",
    score(game) {
      const { document } = parsePictureDocument(TUTORIAL_PICTURE_SOURCES[3]!);
      const area = footprintMask(
        compileEditDocument(document, PROFILES["2.936"]),
        "ledger-stand",
        "visual",
      );
      const visual = renderedPicture(game, 3);
      let cells = 0;
      let green = 0;
      for (let i = 0; i < area.length; i++)
        if (area[i] === 1) {
          cells++;
          if (visual?.[i] === 10) green++;
        }
      const swatchShare = cells ? green / cells : 0;
      return { scores: { swatchShare }, match: swatchShare >= 0.5 };
    },
  },
};

// --- Runner -------------------------------------------------------------

interface Args {
  cases: string[];
  provider: LlmConfig["provider"];
  model?: string;
  effort?: LlmConfig["effort"];
  budgetUsd?: number;
  repeats: number;
  dryRun: boolean;
  live: boolean;
  out: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    cases: [],
    provider: "stub",
    repeats: 1,
    dryRun: false,
    live: false,
    out: "evals/results/references",
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!;
    if (key === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (key === "--live") {
      args.live = true;
      continue;
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`${key} needs a value.`);
    if (key === "--case") args.cases = value.split(",");
    else if (key === "--provider") args.provider = value as LlmConfig["provider"];
    else if (key === "--model") args.model = value;
    else if (key === "--effort") args.effort = value as LlmConfig["effort"];
    else if (key === "--budget-usd") args.budgetUsd = Number(value);
    else if (key === "--repeats") args.repeats = Number(value);
    else if (key === "--out") args.out = value;
    else throw new Error(`Unknown option ${key}`);
  }
  if (args.dryRun) args.provider = "stub";
  if (args.cases.length === 0 || args.cases.includes("all")) args.cases = Object.keys(CASES);
  for (const id of args.cases)
    if (!CASES[id]) throw new Error(`Unknown case ${id}; known: ${Object.keys(CASES).join(", ")}.`);
  if (!Number.isInteger(args.repeats) || args.repeats < 1 || args.repeats > 5)
    throw new Error("--repeats must be an integer from 1 to 5.");
  if (args.provider === "stub" && !args.dryRun)
    throw new Error("Use --dry-run for the offline stub.");
  if (args.provider !== "stub") {
    const model = args.model ?? DEFAULT_MODELS[args.provider];
    if (!MODEL_CAPABILITIES[model]?.price)
      throw new Error(`No price is known for ${model}, so --budget-usd could not be enforced.`);
    args.budgetUsd = assertLiveRun({
      live: args.live,
      budgetUsd: args.budgetUsd,
      plan: `the reference cases ${args.cases.join(", ")} with ${args.provider} ${model}`,
      offline: "--dry-run",
    });
  }
  return args;
}

function configFor(args: Args, budgetUsd: number): LlmConfig {
  if (args.provider === "stub")
    return { provider: "anthropic", apiKey: "dry-run", model: DEFAULT_MODELS.anthropic, budgetUsd };
  const apiKey =
    args.provider === "openai"
      ? (process.env["OPENAI_API_KEY"] ?? "")
      : (process.env["ANTHROPIC_API_KEY"] ?? "");
  if (!apiKey)
    throw new Error(
      `Set ${args.provider === "openai" ? "OPENAI" : "ANTHROPIC"}_API_KEY for a live run.`,
    );
  return {
    provider: args.provider,
    apiKey,
    model: args.model ?? DEFAULT_MODELS[args.provider],
    budgetUsd,
    ...(args.effort !== undefined ? { effort: args.effort } : {}),
  };
}

interface RunReport {
  case: string;
  repeat: number;
  match: boolean;
  scores: Scores;
  /** Each read_reference_image call's size, region and grid, in call order. */
  views: { size: unknown; region: unknown; grid: unknown }[];
  /** Attached art the turn wrote from or said it matched without viewing it. */
  unviewed: string[];
  requests: number;
  tokens: { input: number; cached: number; output: number };
  costUsd: number;
  usageIncomplete: boolean;
  text: string;
  error?: string;
  wallMs: number;
}

async function runCase(
  id: string,
  args: Args,
  repeat: number,
  allowance: number,
  dir: string,
): Promise<RunReport> {
  const bench = CASES[id]!;
  const { files, words, project } = buildTutorial();
  const game = {
    title: "The Adventure Department",
    files,
    words,
    authoringState: project!.authoringState,
  };
  const stored = bench.references();
  const attach = stored.map((reference) => reference.id);
  const options = {
    config: configFor(args, allowance),
    runtime: {
      referenceArt: async (attached: readonly string[]) =>
        referenceSource(stored, attached, decodePng),
    },
  };
  // The clients bind fetch when a conversation opens, so the script goes in first.
  const scripted = args.dryRun ? installScriptedProvider("anthropic") : undefined;
  scripted?.use(createReferenceStub("reference-region"));
  const { room, request } = bench;
  let agent: ReturnType<typeof openRoomBuilder | typeof openAppAgent>;
  let run: () => Promise<string>;
  if (bench.build) {
    const builder = openRoomBuilder(game, options);
    agent = builder;
    run = async () => {
      await builder.build({ room, from: 1, playerNotes: [request] });
      return `room ${room} written`;
    };
  } else {
    const panel = openAppAgent(game, options);
    agent = panel;
    run = async () => (await panel.send("create", request, room, attach)).text;
  }
  const { record } = agent;
  const t0 = performance.now();
  let text = "";
  let error: string | undefined;
  try {
    text = await run();
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    scripted?.restore();
  }
  const tokens = { input: 0, cached: 0, output: 0 };
  for (const { usage } of record.telemetry) {
    tokens.input += usage?.input ?? 0;
    tokens.cached += usage?.cachedInput ?? 0;
    tokens.output += usage?.output ?? 0;
  }
  writeFileSync(join(dir, `${id}-r${repeat}.transcript.json`), lightTranscript(agent.transcript()));
  return {
    case: id,
    repeat,
    ...(error ? { scores: {}, match: false } : bench.score(openContainer(new Map(agent.files())))),
    views: record.calls
      .filter((call) => call.tool === "read_reference_image")
      .map(({ args: { size, region, grid } }) => ({ size, region, grid })),
    unviewed: referenceUnderFetch({
      attached: referenceSource(stored, attach, decodePng)!.art.map((art) => art.id),
      calls: record.calls,
      text,
    }),
    requests: record.telemetry.length,
    tokens,
    costUsd: record.costUsd(),
    usageIncomplete:
      error !== undefined || record.telemetry.some((request) => request.usageIncomplete),
    text: text.slice(0, 400),
    ...(error ? { error } : {}),
    wallMs: performance.now() - t0,
  };
}

/** Per case: runs, matches, mean tokens, cost and read_reference_image calls. */
function perCase(runs: readonly RunReport[]) {
  return [...new Set(runs.map((run) => run.case))].map((id) => {
    const group = runs.filter((run) => run.case === id);
    const mean = (pick: (run: RunReport) => number) =>
      group.reduce((sum, run) => sum + pick(run), 0) / group.length;
    return {
      case: id,
      runs: group.length,
      matches: group.filter((run) => run.match).length,
      meanInputTokens: Math.round(mean((run) => run.tokens.input)),
      meanOutputTokens: Math.round(mean((run) => run.tokens.output)),
      meanCostUsd: mean((run) => run.costUsd),
      meanViews: mean((run) => run.views.length),
      underFetch: group.filter((run) => run.unviewed.length).length,
    };
  });
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cap = args.dryRun ? Infinity : args.budgetUsd!;
  const model = args.model ?? DEFAULT_MODELS[args.provider];
  const dir = join(
    args.out,
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${args.dryRun ? "dry-run" : `${args.provider}-${model}`}`,
  );
  mkdirSync(dir, { recursive: true });
  const agents = [];
  if (args.provider !== "stub")
    for (const surface of new Set(
      args.cases.map((id) => (CASES[id]!.build ? ("room" as const) : ("create" as const))),
    ))
      agents.push(await keepAgentSnapshot(dir, surface, args.provider, model));
  const runs: RunReport[] = [];
  const skipped: { case: string; repeat: number; reason: string }[] = [];
  let spent = 0;
  for (const id of args.cases)
    for (let repeat = 1; repeat <= args.repeats; repeat++) {
      const remaining = cap - spent;
      if (remaining < MIN_RUN_USD) {
        skipped.push({
          case: id,
          repeat,
          reason: `budget spent ($${spent.toFixed(4)} of $${cap})`,
        });
        continue;
      }
      const report = await runCase(
        id,
        args,
        repeat,
        Number.isFinite(remaining) ? remaining : 1000,
        dir,
      );
      spent += report.costUsd;
      runs.push(report);
      const views = report.views
        .map((v) => `${v.size ?? "default"}${v.region ? "+region" : ""}${v.grid ? "+grid" : ""}`)
        .join(", ");
      console.log(
        `${report.match ? "match" : "no match"} ${id} r${repeat}: ${report.views.length} views` +
          (views ? ` (${views})` : "") +
          `, ${report.requests} requests, ${report.tokens.input} input tokens, $${report.costUsd.toFixed(4)}` +
          (report.unviewed.length ? `, unviewed ${report.unviewed.join(", ")}` : "") +
          (report.error ? ` — ${report.error}` : ""),
      );
    }
  const summary = {
    provider: args.provider,
    model,
    agents,
    dryRun: args.dryRun,
    budgetUsd: Number.isFinite(cap) ? cap : null,
    cases: perCase(runs),
    runs,
    skipped,
    totals: {
      runs: runs.length,
      matches: runs.filter((run) => run.match).length,
      views: runs.reduce((n, run) => n + run.views.length, 0),
      requests: runs.reduce((n, run) => n + run.requests, 0),
      costUsd: spent,
      overshootUsd: Number.isFinite(cap) ? Math.max(0, spent - cap) : 0,
      usageIncomplete: runs.some((run) => run.usageIncomplete),
    },
  };
  const path = join(dir, "report.json");
  writeFileSync(path, JSON.stringify(summary, null, 2) + "\n");
  console.log(`Report: ${path}`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
