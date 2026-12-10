// Measure Home, cold catalog Play and the Create shell from the emitted
// module graph. Static closures count each downloaded chunk once. The Home
// presence check and the cold-Play activity roots include their dynamic
// imports; editor families, the agent and debugging wait for their actions.
// Module-path checks enforce those activity boundaries independently of size.
//
//   npm run build && npm run check:bundle
//   npm run check:bundle -- --warn    report only; `npm run build` uses this
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { BUNDLE_GRAPH_PATH } from "../app/bundle-graph.config.ts";
import { DEV_KEYS_PATH } from "../app/devKeys.config.ts";
import {
  HOME_ENTRY,
  HOME_START,
  PLAY_START,
  AUTHORING_MODULES,
  DEBUGGER_MODULES,
  TESTS_MODULES,
  ROOM_ANALYSIS_MODULES,
  isHomeDeferredModule,
  isStudioModule,
} from "./deferred-modules.mjs";

export interface GraphChunk {
  readonly file: string;
  readonly isEntry: boolean;
  readonly imports: readonly string[];
  readonly dynamicImports: readonly string[];
  readonly css: readonly string[];
  /** Source modules, relative to the repository root. */
  readonly modules: readonly string[];
}

export interface BundleGraph {
  readonly chunks: readonly GraphChunk[];
  readonly assets: readonly { readonly file: string }[];
  /**
   * Each emitted worker's own chunk graph — the main bundle sees a worker
   * only as an opaque asset, so its internal static imports are recorded
   * inside the worker's bundle build. Keyed by the worker's entry file.
   */
  readonly workers?: Readonly<Record<string, readonly GraphChunk[]>>;
}

/**
 * A worker bundle's startup closure: the entry chunk and every chunk it
 * statically imports, each exactly once — the bytes a browser fetches when
 * the worker starts. Dynamic imports (a lazy feature like the execution
 * debugger) are action-triggered and stay out. Follows the compiled
 * `imports` lists, not source syntax, so minified output counts correctly.
 */
export function workerStaticClosure(chunks: readonly GraphChunk[], entry: string): GraphChunk[] {
  const byFile = new Map(chunks.map((chunk) => [chunk.file, chunk]));
  // An incomplete record is a broken proof, not zero bytes: a graph that
  // lost the startup entry, or a chunk a static import names, is refused
  // rather than silently omitted from the measured total.
  if (!byFile.has(entry)) {
    throw new Error(
      `worker bundle graph has no record of entry ${entry}; its startup bytes cannot be measured`,
    );
  }
  const into: GraphChunk[] = [];
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    const chunk = byFile.get(file);
    if (chunk === undefined) {
      throw new Error(
        `worker bundle graph lost ${file}, statically imported by the startup closure of ${entry}; its startup bytes cannot be measured`,
      );
    }
    if (into.includes(chunk)) continue;
    into.push(chunk);
    pending.push(...chunk.imports);
  }
  return into;
}

/**
 * A worker's entry chunk must stay a side-effect endpoint: WebKit module
 * workers re-evaluate the entry's chunk when a lazily loaded chunk imports
 * it back — the worker's main-script record is not reused as a module
 * record — and the second evaluation's `self.onmessage` rebinding steals
 * the wire (proven: engine.worker evaluated twice, subsequent commands
 * answered by the second context's inert hooks). Returns each entry file
 * statically reachable from a non-entry chunk, naming the first importer on
 * the path. Dynamic imports are action-triggered and do not count.
 */
export function workerEntryImportBacks(
  chunks: readonly GraphChunk[],
): readonly { entry: string; importer: string }[] {
  const byFile = new Map(chunks.map((chunk) => [chunk.file, chunk]));
  const entries = new Set(chunks.filter((chunk) => chunk.isEntry).map((chunk) => chunk.file));
  const found = new Map<string, { entry: string; importer: string }>();
  for (const chunk of chunks) {
    if (chunk.isEntry) continue;
    const pending = chunk.imports.map((file) => ({ file, importer: chunk.file }));
    const seen = new Set<string>();
    while (pending.length > 0) {
      const { file, importer } = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      if (entries.has(file)) {
        found.set(`${file}${importer}`, { entry: file, importer });
        continue;
      }
      const dep = byFile.get(file);
      if (dep !== undefined) pending.push(...dep.imports.map((d) => ({ file: d, importer: file })));
    }
  }
  return [...found.values()];
}

interface Size {
  readonly raw: number;
  readonly gzip: number;
  readonly brotli: number;
}

type Group = "entry" | "home" | "js" | "css" | "workers" | "fonts";

/**
 * Budgets in bytes (gzip level 9, brotli quality 11). Each began as a measured
 * build's size plus about 10% headroom, rounded: the entry and startup
 * JavaScript after the AI authoring stack moved behind a dynamic import,
 * and the CSS from the 1.1.0-rc.4 build. Workers were re-measured for 1.2
 * with the smaller headroom recorded below. The startup JavaScript budget
 * kept its value when the Home-start tutorial build joined the measure.
 * A budget is a heads-up: going over it warns, so the growth is seen and
 * explained. Only a size beyond BUDGET_CEILING times its budget fails the
 * build. Raise one when a warning keeps recurring, saying in the commit what
 * grew and why it must load before the first frame; moving the code behind a
 * dynamic import comes first.
 */
/** How far over its budget a group may grow before the build fails. */
export const BUDGET_CEILING = 1.1;

/** "over" warns; "beyond" fails the build. */
export function budgetVerdict(size: number, budget: number): "within" | "over" | "beyond" {
  if (size <= budget) return "within";
  return size <= budget * BUDGET_CEILING ? "over" : "beyond";
}

const BUDGETS: Record<Group, { readonly gzip: number; readonly brotli: number }> = {
  // Both variable Latin fonts are used on Home and preloaded: 51.6 kB WOFF2,
  // including the UI symbols. WOFF2 is already compressed; allow 55 kB.
  fonts: { gzip: 55_000, brotli: 55_000 },
  // The entry chunk alone after built-in template markdown moved behind its
  // loader: measured 251.5 kB gzip, 208.2 kB brotli. The rounded budget keeps
  // about a fifth in reserve for shell copy and shared runtime growth.
  entry: { gzip: 300_000, brotli: 250_000 },
  home: { gzip: 300_000, brotli: 250_000 },
  // Home through cold catalog Play: 565.0 kB gzip, 472.1 kB brotli after
  // the agent, debugger, editor and preview boundaries, plus the shared dismiss
  // control, first-run tip and reported-spend line in the shell. Home's GPU
  // stage and tutorial build wait for Play. The game card's play split button
  // and Download… dialog joined the Home path, which cannot wait for a later
  // chunk: measured 474.5 kB brotli.
  // Room-flow analysis starts with the map or Create in a separate worker.
  // 1.2.1 left this group at 593.6 kB gzip, 499.5 kB brotli, and the warning
  // recurred on main. 1.2.5's platform looks, menu strip, CGA display and
  // screen geometry in Play bring it to 610.9 kB gzip, 514.9 kB brotli, and
  // the release-review fixes (the CRT-warped menu pointer, the script buffer
  // migration) to 617.2 kB gzip, 520.4 kB brotli; the warning recurred.
  js: { gzip: 620_000, brotli: 523_000 },
  // The stylesheets of those chunks: 16.4 kB gzip, 14.3 kB brotli.
  css: { gzip: 16_500, brotli: 14_500 },
  // The 1.2 engine and catalog workers share Engine's synchronous native
  // preview staging. Debugging and source compilation load on demand.
  // Complete document admission retains encoder exports alongside the runtime
  // decoders in shared worker modules: 164.7 kB gzip, 138.3 kB brotli.
  // Version 3 timeline readers synchronously verify document hashes and bounded
  // workspaces before replay: 166.6 kB gzip, 139.9 kB brotli. Admission and its
  // compiler remain outside the startup closure.
  // Candidate room-entry checks share Engine's private idle/cache state and
  // remain synchronous. Entering Create grants authority on the existing MAIN
  // run without a reboot, through a message gate and frozen-run denial. Together
  // they bring this closure to 167.5 kB gzip, 140.5 kB brotli; restart
  // validation and the admission controller still load only for Create.
  // Executable-only recording boots and the oversize rotation guard bring
  // the closure to 168.1 kB gzip and 141.1 kB brotli. 1.2.1 left it at
  // 178.5 kB gzip, 149.4 kB brotli, and the warning recurred on main.
  // 1.2.5 adds interpreter behavior that stays synchronous inside the
  // engine worker: the Amiga menu strip and its save and restore windows,
  // the picture dissolve, and the PC display adapters with their CGA
  // tables and cel provenance. Measured 217.2 kB gzip, 180.0 kB brotli; the
  // authored script buffer floor brings it to 220.4 kB gzip, 182.6 kB
  // brotli. The warning recurred on every lane of that release.
  // 1.2.6 and 1.3 add synchronous Engine runtime behavior: authentic
  // restart.game and restore.game state transitions, Engine .SAV capture and
  // restore hooks (savFiles.ts itself loads on demand), and PC click-to-walk
  // cycle stepping (pcWalkTarget, pcClickWalkReady). Measured 226.7 kB gzip,
  // 187.7 kB brotli; the warning recurred across 1.3 lanes.
  // 1.3.1's opening inspection shares the engine worker instead of a second
  // worker bundle duplicating it: measured 136.8 kB gzip, 112.9 kB brotli.
  // The budget is that closure plus about fifteen percent.
  workers: { gzip: 157_000, brotli: 130_000 },
};

const GROUP_LABELS: Record<Group, string> = {
  fonts: "startup fonts",
  entry: "entry chunk",
  home: "Home JavaScript",
  js: "startup JavaScript",
  css: "startup CSS",
  workers: "startup workers",
};

const STUDIO_WORKERS = [/(^|\/)(route|tests)\.worker-[^/]*\.js$/];

/** Collect the strict static import closure for `roots`, rejecting missing chunk records. */
export function collectStaticClosure(
  roots: readonly string[],
  byFile: ReadonlyMap<string, GraphChunk>,
  into: GraphChunk[] = [],
): GraphChunk[] {
  const seen = new Set(into.map((chunk) => chunk.file));
  const pending = [...roots];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    const chunk = byFile.get(file);
    if (!chunk) throw new Error(`Bundle graph is missing referenced chunk ${file}.`);
    seen.add(file);
    into.push(chunk);
    pending.push(...chunk.imports);
  }
  return into;
}

function main(): void {
  const dist = join(import.meta.dirname, "..", "app", "dist");
  const graphPath = BUNDLE_GRAPH_PATH;
  const warnOnly = process.argv.includes("--warn");

  if (!existsSync(graphPath)) {
    console.error(
      `Bundle budget: ${graphPath} is missing. Run \`npm run build\` first; the graph is written by app/vite.config.ts.`,
    );
    process.exit(1);
  }
  const graph = JSON.parse(readFileSync(graphPath, "utf8")) as BundleGraph;
  const byFile = new Map(graph.chunks.map((chunk) => [chunk.file, chunk]));

  const entries = graph.chunks.filter((chunk) => chunk.isEntry);
  if (entries.length !== 1) {
    console.error(`Bundle budget: expected one entry chunk, found ${entries.length}.`);
    process.exit(1);
  }
  const entry = entries[0]!;
  if (!entry.modules.includes(HOME_ENTRY)) {
    throw new Error(`Home entry chunk is missing ${HOME_ENTRY}; update the shared Home entry.`);
  }

  // Home and Play are measured separately; every root contributes its strict static closure.
  const staticClosure = (roots: readonly string[], into: GraphChunk[]): void => {
    collectStaticClosure(roots, byFile, into);
  };
  const home: GraphChunk[] = [];
  staticClosure([entry.file], home);
  for (const module of HOME_START) {
    const chunk = graph.chunks.find((candidate) => candidate.modules.includes(module));
    if (chunk === undefined) throw new Error(`Home activity chunk is missing ${module}`);
    staticClosure([chunk.file], home);
  }
  const boot: GraphChunk[] = [...home];
  for (const module of PLAY_START) {
    const chunk = graph.chunks.find((candidate) => candidate.modules.includes(module));
    if (!chunk) {
      console.error(`Bundle budget: no activity chunk carries ${module}; update PLAY_START.`);
      process.exit(1);
    }
    staticClosure([chunk.file], boot);
  }
  // Development keys never ship: no emitted file may name their endpoint.
  for (const file of readdirSync(join(dist, "assets")))
    if (readFileSync(join(dist, "assets", file), "latin1").includes(DEV_KEYS_PATH)) {
      console.error(`${file} names ${DEV_KEYS_PATH}; development keys must stay out of builds.`);
      process.exit(1);
    }
  const css = [...new Set(boot.flatMap((chunk) => chunk.css))];
  const bootCode = boot.map((chunk) => readFileSync(join(dist, chunk.file), "latin1"));
  // A worker is an emitted asset that a startup chunk names by URL.
  const workerEntries = graph.assets
    .map((asset) => asset.file)
    .filter((file) => file.endsWith(".js"))
    .filter((file) => bootCode.some((code) => code.includes(file.split("/").pop()!)));
  // Each startup worker counts its whole static import closure — a lazily
  // split feature's shared chunks are still initial download bytes. A
  // worker with no recorded graph fails rather than undercounting.
  const workerChunks: GraphChunk[] = [];
  const failures: string[] = [];
  const warnings: string[] = [];
  for (const workerEntry of workerEntries) {
    const record = graph.workers?.[workerEntry];
    if (record === undefined) {
      failures.push(
        `${workerEntry} is started by a startup chunk but has no recorded worker chunk graph; its static imports cannot be counted. Rebuild so app/vite.config.ts's worker plugin records it.`,
      );
      continue;
    }
    try {
      for (const chunk of workerStaticClosure(record, workerEntry))
        if (!workerChunks.includes(chunk)) workerChunks.push(chunk);
    } catch (error) {
      failures.push(String(error instanceof Error ? error.message : error));
    }
  }
  // Every recorded worker bundle — not only startup ones — keeps its entry
  // a side-effect endpoint: a lazily split feature must never import the
  // entry chunk back.
  for (const record of Object.values(graph.workers ?? {})) {
    for (const back of workerEntryImportBacks(record)) {
      failures.push(
        `${back.entry} is statically imported back by ${back.importer}: WebKit module workers re-evaluate the entry chunk, and its side effects steal the wire. Keep worker entries side-effect endpoints (vite.config.ts worker-shared split).`,
      );
    }
  }
  const workers = workerChunks.map((chunk) => chunk.file);

  const sizes = new Map<string, Size>();
  function sizeOf(file: string): Size {
    const cached = sizes.get(file);
    if (cached) return cached;
    const bytes = readFileSync(join(dist, file));
    const size = {
      raw: bytes.length,
      gzip: gzipSync(bytes, { level: 9 }).length,
      brotli: brotliCompressSync(bytes).length,
    };
    sizes.set(file, size);
    return size;
  }

  const groups: Record<Group, readonly string[]> = {
    entry: [entry.file],
    home: home.map((chunk) => chunk.file),
    js: boot.map((chunk) => chunk.file),
    css,
    workers,
    fonts: existsSync(join(dist, "fonts"))
      ? readdirSync(join(dist, "fonts"))
          .filter((file) => file.endsWith(".woff2"))
          .map((file) => `fonts/${file}`)
      : [],
  };
  if (groups.fonts.length !== 2)
    failures.push(`Expected two bundled UI fonts, found ${groups.fonts.length}.`);

  const kB = (bytes: number): string => `${(bytes / 1000).toFixed(1)} kB`;
  const createEntry = graph.chunks.find((chunk) =>
    chunk.modules.includes("app/src/studio/workspace/CreateWorkspace.vue"),
  );
  if (createEntry === undefined) failures.push("Create workspace has no activity chunk.");
  else {
    const create: GraphChunk[] = [];
    staticClosure([createEntry.file], create);
    const added = create.filter((chunk) => !boot.includes(chunk));
    const total = added.reduce(
      (sum, chunk) => ({
        gzip: sum.gzip + sizeOf(chunk.file).gzip,
        brotli: sum.brotli + sizeOf(chunk.file).brotli,
      }),
      { gzip: 0, brotli: 0 },
    );
    console.log(
      `Create shell JavaScript: +${kB(total.gzip)} gzip, +${kB(total.brotli)} brotli after Play`,
    );
    for (const chunk of create)
      for (const module of new Set(chunk.modules))
        if (
          AUTHORING_MODULES.some((pattern) => pattern.test(module)) ||
          /(?:^|\/)node_modules\/monaco-editor\//.test(module) ||
          /^app\/src\/studio\/(PictureStudio|view\/ViewStudio|workspace\/(LogicEditor|WordsEditor|TableEditor|SoundPanel))\.vue/.test(
            module,
          )
        )
          failures.push(
            `${module} is in the Create shell closure (${chunk.file}); editor families and the agent load on first use.`,
          );
  }

  for (const group of Object.keys(groups) as Group[]) {
    const files = [...groups[group]].sort((a, b) => sizeOf(b).gzip - sizeOf(a).gzip);
    const total = files.reduce(
      (sum, file) => ({
        raw: sum.raw + sizeOf(file).raw,
        gzip: sum.gzip + sizeOf(file).gzip,
        brotli: sum.brotli + sizeOf(file).brotli,
      }),
      { raw: 0, gzip: 0, brotli: 0 },
    );
    const budget = BUDGETS[group];
    console.log(
      `${GROUP_LABELS[group]}: ${kB(total.gzip)} gzip / ${kB(budget.gzip)}, ${kB(total.brotli)} brotli / ${kB(budget.brotli)}`,
    );
    for (const file of files) {
      const size = sizeOf(file);
      console.log(
        `  ${file}  ${kB(size.raw)} raw, ${kB(size.gzip)} gzip, ${kB(size.brotli)} brotli`,
      );
    }
    for (const encoding of ["gzip", "brotli"] as const) {
      const verdict = budgetVerdict(total[encoding], budget[encoding]);
      if (verdict === "within") continue;
      const largest = files[0]!;
      const message =
        `${GROUP_LABELS[group]} is ${kB(total[encoding])} ${encoding}, over its ${kB(budget[encoding])} budget` +
        (verdict === "beyond" ? ` and its ${kB(budget[encoding] * BUDGET_CEILING)} ceiling` : "") +
        (files.length > 1
          ? ` (largest: ${largest} at ${kB(sizeOf(largest)[encoding])})`
          : ` (${largest})`);
      (verdict === "beyond" ? failures : warnings).push(message);
    }
  }

  for (const chunk of home)
    for (const module of new Set(chunk.modules))
      if (isHomeDeferredModule(module))
        failures.push(
          `${module} is in the Home entry closure (${chunk.file}); load it when its activity opens.`,
        );
  for (const chunk of boot)
    for (const module of chunk.modules)
      if (isStudioModule(module) || TESTS_MODULES.some((pattern) => pattern.test(module)))
        failures.push(
          `${module} is in the startup chunk ${chunk.file}; Studio code must load through a dynamic import.`,
        );
  for (const chunk of boot)
    for (const module of new Set(chunk.modules))
      if (AUTHORING_MODULES.some((pattern) => pattern.test(module)))
        failures.push(
          `${module} is in the startup chunk ${chunk.file}; the AI authoring stack must load through app/src/agent/authoringLoader.ts.`,
        );
  for (const chunk of boot)
    for (const module of chunk.modules)
      if (ROOM_ANALYSIS_MODULES.some((pattern) => pattern.test(module)))
        failures.push(
          `${module} is in the Play startup chunk ${chunk.file}; room analysis must load with the map or Create.`,
        );
  for (const worker of workerEntries)
    if (STUDIO_WORKERS.some((pattern) => pattern.test(worker)))
      failures.push(`${worker} is started by a startup chunk; Studio workers must stay lazy.`);
  for (const chunk of workerChunks)
    for (const module of chunk.modules)
      if (ROOM_ANALYSIS_MODULES.some((pattern) => pattern.test(module)))
        failures.push(
          `${module} is in the startup closure of worker chunk ${chunk.file}; room analysis must load with the map or Create.`,
        );
  for (const chunk of workerChunks)
    for (const module of chunk.modules)
      if (DEBUGGER_MODULES.some((pattern) => pattern.test(module)))
        failures.push(
          `${module} is in the startup closure of worker chunk ${chunk.file}; the execution debugger must load through app/src/worker/debugLoader.ts's dynamic import.`,
        );

  if (warnings.length > 0) {
    console.warn("\nBundle budget heads-up:");
    for (const warning of warnings) {
      console.warn(`- ${warning}`);
      if (process.env["GITHUB_ACTIONS"] === "true") console.warn(`::warning::${warning}`);
    }
    console.warn(
      "Move the code behind a dynamic import, or raise the budget with the reason in the commit.",
    );
  }
  if (failures.length > 0) {
    console.error(`\nBundle budget ${warnOnly ? "warnings" : "failed"}:`);
    for (const failure of failures) console.error(`- ${failure}`);
    console.error(
      "Move the code behind a dynamic import, or raise the budget in scripts/check-bundle-budget.ts with the reason in the commit.",
    );
    if (!warnOnly) process.exit(1);
  } else {
    console.log(
      `\nBundle budget: startup path ${warnings.length > 0 ? "within its ceiling" : "within budget"}; Studio and the AI authoring stack stay lazy.`,
    );
  }
}

// Run only when invoked as the CLI; tests import the exported helpers.
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  main();
}
