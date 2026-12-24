import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import vue from "@vitejs/plugin-vue";
import { defineConfig, type DevEnvironment, type Plugin } from "vite";
import { scanFixtures, type DiscoveredFixture } from "../test/fixtures.ts";
import { BUILTIN_GAME_BUILDERS } from "../test/game-fixture.ts";
import { KNOWN_GAMES } from "../src/games/knownGames.ts";
import { canonicalResourceName } from "../src/types.ts";
import {
  gameRevision,
  isPlayableFileName,
  readPublicMetadata,
} from "./src/project/gameMetadata.ts";
import { preferCatalogedEdition } from "./src/project/gameTypes.ts";
import type { GameIdentity } from "../src/gameIdentity.ts";
import type { ProfileId } from "../src/runtime/profile.ts";
import { BUNDLE_GRAPH_PATH } from "./bundle-graph.config.ts";
import {
  DEV_KEYS_PATH,
  devKeysFromEnv,
  isLoopbackRequest,
} from "./src/settings/devProviderKeys.ts";

export interface InstalledFixtureDescriptor {
  readonly folder: string;
  readonly hash?: string | undefined;
  readonly alias: string;
  readonly title: string;
  readonly author?: string | undefined;
  readonly wordsSha256?: string | undefined;
  readonly objectSha256?: string | undefined;
  readonly revision?: string | undefined;
  readonly walkthroughLabel?: string | undefined;
  /** The interpreter a GAME.JSON export declared; detection decides without one. */
  readonly profile?: ProfileId | undefined;
  /** A remix's declared immediate parent; absent on plain editions and originals. */
  readonly parent?: GameIdentity | undefined;
}

/**
 * Dev-only fixture server: autodiscovers installed games under ../games/.
 * A subfolder with AGI resource directories is served at
 * /fixtures/<folder>/<file> or /fixtures/<hash>/<file>.
 * GET /fixtures/ returns the installed games.
 * NEVER shipped: build output contains no fixture data.
 */
/** Revision of exactly the file set the client will fetch for a target. */
async function servedRevision(
  files: ReadonlyMap<string, Uint8Array> | Record<string, Uint8Array>,
): Promise<string> {
  const served: Record<string, Uint8Array> = {};
  for (const [name, bytes] of files instanceof Map ? [...files] : Object.entries(files))
    if (isPlayableFileName(name)) served[canonicalResourceName(name)] = bytes;
  return gameRevision(served);
}

/**
 * The installed-game manifest for the scanned fixtures. A fixture's
 * supported GAME.JSON is read with the same public validator the Add
 * game/folder and ZIP import apply — an export's declared title, interpreter
 * and parent travel to the descriptor, and metadata the validator refuses
 * rejects the fixture rather than silently dropping the declaration.
 * PROJECT.JSON and its storage/history payloads are never imported here.
 *
 * Recognized-family detection (the WORDS.TOK + OBJECT pair) is context, not
 * equality: the catalog alias and title describe the fixture only when its
 * served bundle is the pinned exact edition — or when the recognized game
 * pins no revision at all, as with platform ports whose pair is the whole
 * recognition. A changed bundle keeps its folder spelling and its own
 * title instead of being renamed to the original edition.
 */
export async function describeInstalledFixtures(
  fixtures: readonly DiscoveredFixture[],
): Promise<InstalledFixtureDescriptor[]> {
  // A project export beside a plain edition of the same game keeps its
  // folder as alias, so the edition alone answers to the catalog alias.
  const shadowed = (fixture: DiscoveredFixture): boolean =>
    (fixture.files.has("project.json") || fixture.files.has("game.json")) &&
    fixtures.some(
      (other) =>
        other !== fixture &&
        other.wordsSha256 !== undefined &&
        other.wordsSha256 === fixture.wordsSha256 &&
        !other.files.has("project.json") &&
        !other.files.has("game.json"),
    );
  return Promise.all(
    fixtures.map(async (fixture) => {
      const known = shadowed(fixture) ? null : (fixture.known ?? null);
      const served: Record<string, Uint8Array> = {};
      for (const actual of fixture.files.values())
        if (isPlayableFileName(actual))
          served[canonicalResourceName(actual)] = new Uint8Array(
            readFileSync(join(fixture.dir, actual)),
          );
      const revision = await gameRevision(served);
      let declared: ReturnType<typeof readPublicMetadata> | null = null;
      const gameJson = fixture.files.get("game.json");
      if (gameJson) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(join(fixture.dir, gameJson), "utf8"));
        } catch {
          throw new Error(
            `games/${fixture.folder}/GAME.JSON contains invalid JSON. Obtain a fresh copy of the game or correct its metadata.`,
          );
        }
        declared = readPublicMetadata(parsed);
      }
      const exactEdition =
        known !== null && (known.targetRevision === undefined || revision === known.targetRevision);
      // A scanned title that is only the family default (the recognized
      // game's own title) belongs to the exact edition; a changed bundle
      // falls back to its folder name rather than claiming it.
      const ownTitle = fixture.title !== known?.title ? fixture.title : fixture.folder;
      return {
        folder: fixture.folder,
        hash: fixture.hash,
        alias: exactEdition ? known.alias : fixture.folder,
        title: declared?.title ?? (exactEdition ? known.title : ownTitle),
        ...(fixture.author ? { author: fixture.author } : {}),
        ...(fixture.wordsSha256 ? { wordsSha256: fixture.wordsSha256 } : {}),
        ...(fixture.objectSha256 ? { objectSha256: fixture.objectSha256 } : {}),
        revision,
        ...(exactEdition && known.walkthroughLabel
          ? { walkthroughLabel: known.walkthroughLabel }
          : {}),
        ...(declared?.profile ? { profile: declared.profile } : {}),
        ...(declared?.metadata?.parent ? { parent: declared.metadata.parent } : {}),
      };
    }),
  );
}

/**
 * The fixture-server spelling resolution, shared with the client: an exact
 * folder spelling names the instance outright; a case-folded folder
 * spelling resolves only when one folder answers; hash, vocabulary, alias
 * and revision spellings resolve only when one instance answers, with the
 * catalogued exact edition preferred when revision evidence is available.
 * Returns the folder, an ambiguity refusal, or null when nothing matches.
 */
export function resolveFixtureFolder(
  games: readonly InstalledFixtureDescriptor[],
  query: string,
): { folder: string } | { ambiguous: string } | null {
  const exact = games.find((g) => g.folder === query);
  if (exact) return { folder: exact.folder };
  const norm = query.toLowerCase();
  const folded = games.filter((g) => g.folder.toLowerCase() === norm);
  if (folded.length === 1) return { folder: folded[0]!.folder };
  if (folded.length > 1) {
    return {
      ambiguous: `Ambiguous fixture query "${query}" matches multiple folders (${folded.map((m) => m.folder).join(", ")}); specify the fixture folder.`,
    };
  }
  const matches = games.filter(
    (g) =>
      g.hash?.toLowerCase() === norm ||
      g.wordsSha256?.toLowerCase() === norm ||
      g.revision?.toLowerCase() === norm ||
      g.alias?.toLowerCase() === norm,
  );
  if (matches.length === 1) return { folder: matches[0]!.folder };
  if (matches.length > 1) {
    const cataloged = preferCatalogedEdition(matches);
    if (cataloged) return { folder: cataloged.folder };
    return {
      ambiguous: `Ambiguous fixture query "${query}" matches multiple editions (${matches.map((m) => m.folder).join(", ")}); specify the fixture folder.`,
    };
  }
  return null;
}

/**
 * One installed entry: the public descriptor bound to the source that serves
 * it — a scanned fixture (its discovered directory and actual filename map)
 * or a builtin builder. The manifest serializes only the descriptors; paths
 * and builders never leave the process.
 */
interface InstalledEntry {
  readonly descriptor: InstalledFixtureDescriptor;
  readonly source:
    | { readonly kind: "physical"; readonly fixture: DiscoveredFixture }
    | { readonly kind: "builtin"; readonly build: () => { files: Record<string, Uint8Array> } };
}

export function fixtureServer(
  discover: () => readonly DiscoveredFixture[] = () => scanFixtures().all,
): Plugin {
  const installedEntries = async (): Promise<InstalledEntry[]> => {
    const fixtures = discover();
    const descriptors = await describeInstalledFixtures(fixtures);
    const entries: InstalledEntry[] = fixtures.map((fixture, index) => ({
      descriptor: descriptors[index]!,
      source: { kind: "physical", fixture },
    }));
    for (const known of KNOWN_GAMES) {
      if (!known.builtin) continue;
      const build = BUILTIN_GAME_BUILDERS[known.alias];
      if (!build) continue;
      // One transport key names exactly one source: a physical folder spelled
      // exactly the builtin's key owns it. Shared vocabulary, alias, revision
      // or a case-folded spelling never suppress the virtual entry — those
      // stay separately addressable through their own folder keys.
      if (entries.some((entry) => entry.descriptor.folder === known.alias)) continue;
      entries.push({
        descriptor: {
          folder: known.alias,
          hash: known.wordsSha256,
          alias: known.alias,
          title: known.title,
          author: known.author,
          revision: await servedRevision(build().files),
          ...(known.walkthroughLabel ? { walkthroughLabel: known.walkthroughLabel } : {}),
        },
        source: { kind: "builtin", build },
      });
    }
    return entries;
  };
  return {
    name: "agi-fixture-server",
    configureServer(server) {
      server.middlewares.use("/fixtures", (req, res, next) => {
        void (async () => {
          const forbidden = (): void => {
            res.statusCode = 403;
            res.end("forbidden");
          };
          const pathname = (req.url ?? "").split("?")[0]!.replace(/^\//, "");
          if (pathname === "") {
            // Installed-game picker manifest.
            const entries = await installedEntries();
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(entries.map((entry) => entry.descriptor)));
            return;
          }
          // One target, at most one filename. A single trailing slash is the
          // directory-manifest spelling; the segments are decoded exactly once
          // and case, spaces, Unicode normalization and literal percent, ? or
          // # survive untouched. A malformed escape, an empty or extra
          // segment, a dot segment, or a decoded separator or control
          // character refuses the request — it never reaches a path join.
          const segments = (pathname.endsWith("/") ? pathname.slice(0, -1) : pathname).split("/");
          if (segments.length > 2) {
            forbidden();
            return;
          }
          const decoded: string[] = [];
          for (const segment of segments) {
            let value: string;
            try {
              value = decodeURIComponent(segment);
            } catch {
              forbidden();
              return;
            }
            const hasControl = [...value].some((ch) => {
              const cp = ch.codePointAt(0)!;
              return cp < 0x20 || (cp >= 0x7f && cp <= 0x9f);
            });
            if (
              value === "" ||
              value === "." ||
              value === ".." ||
              /[\\/]/.test(value) ||
              hasControl
            ) {
              forbidden();
              return;
            }
            decoded.push(value);
          }
          const [target, fileName] = decoded;
          const entries = await installedEntries();
          const resolved = resolveFixtureFolder(
            entries.map((entry) => entry.descriptor),
            target!,
          );
          if (resolved && "ambiguous" in resolved) {
            res.statusCode = 400;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ error: resolved.ambiguous }));
            return;
          }
          const entry = resolved
            ? entries.find((candidate) => candidate.descriptor.folder === resolved.folder)
            : undefined;
          if (!entry) {
            res.statusCode = 404;
            res.end("not found");
            return;
          }
          if (entry.source.kind === "builtin") {
            const game = entry.source.build();
            if (fileName === undefined) {
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify(Object.keys(game.files).filter(isPlayableFileName)));
              return;
            }
            const bytes =
              isPlayableFileName(fileName) === false
                ? undefined
                : (game.files[fileName.toUpperCase()] ?? game.files[fileName]);
            if (bytes) {
              res.setHeader("content-type", "application/octet-stream");
              res.end(Buffer.from(bytes));
              return;
            }
          } else {
            const fixture = entry.source.fixture;
            if (fileName === undefined) {
              // Directory manifest: the discovered playable files under their
              // actual spellings; sidecars (GAME.JSON, TESTS.JSON, notes) are
              // descriptor input, never transport content.
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify([...fixture.files.values()].filter(isPlayableFileName)));
              return;
            }
            const actual = fixture.files.get(fileName.toLowerCase());
            if (actual !== undefined && isPlayableFileName(actual)) {
              res.setHeader("content-type", "application/octet-stream");
              res.end(readFileSync(join(fixture.dir, actual)));
              return;
            }
          }
          res.statusCode = 404;
          res.end("not found");
        })().catch(next);
      });
    },
  };
}

/**
 * Records the production chunk graph, with each chunk's source modules
 * relative to the repository root (which Vite's manifest omits), at
 * BUNDLE_GRAPH_PATH for scripts/check-bundle-budget.ts — outside the output
 * directory, so a deploy of `dist` never carries it. Each build removes the
 * previous graph before it starts, so one that fails leaves none behind
 * rather than a graph of an older build.
 *
 * Workers bundle in builds of their own whose emitted chunks the main
 * bundle only ever sees as opaque assets — so `worker.plugins` adds the
 * same recorder inside every worker build, keyed by the entry file the
 * startup code names. The budget then counts a startup worker's whole
 * static import closure, never just its entry: a lazily split feature's
 * shared Engine/core chunks are still initial download bytes.
 */
interface GraphChunk {
  file: string;
  isEntry: boolean;
  imports: readonly string[];
  dynamicImports: readonly string[];
  css: readonly string[];
  /** Source modules, relative to the repository root. */
  modules: readonly string[];
}

const repository = join(import.meta.dirname, "..");
const local = (id: string): string => relative(repository, id.split("?")[0]!).replaceAll("\\", "/");

/** Worker-bundle graphs keyed by each worker's emitted entry file. */
const workerGraphs = new Map<string, GraphChunk[]>();

/**
 * Opt-in development keys (src/settings/devProviderKeys.ts): with
 * AGI_DEV_KEYS=1, `vite serve` in development mode hands this machine the
 * provider keys from its environment. Absent from builds and test mode.
 */
function devProviderKeys(): Plugin {
  let enabled = false;
  return {
    name: "agi-dev-provider-keys",
    apply: "serve",
    configResolved(config) {
      enabled = config.mode === "development" && process.env["AGI_DEV_KEYS"] === "1";
    },
    configureServer(server) {
      if (!enabled) return;
      server.middlewares.use(DEV_KEYS_PATH, (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        if (
          req.method !== "GET" ||
          !isLoopbackRequest(req.socket.remoteAddress, req.headers.host)
        ) {
          res.statusCode = 403;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(devKeysFromEnv(process.env)));
      });
    },
  };
}

function workerBundleGraph(): Plugin {
  return {
    name: "agi-worker-bundle-graph",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks: GraphChunk[] = [];
      let entry: string | null = null;
      for (const output of Object.values(bundle)) {
        if (output.type !== "chunk") continue;
        chunks.push({
          file: output.fileName,
          isEntry: output.isEntry,
          imports: output.imports,
          dynamicImports: output.dynamicImports,
          css: [...(output.viteMetadata?.importedCss ?? [])],
          modules: output.moduleIds.map(local),
        });
        if (output.isEntry) entry = output.fileName;
      }
      if (entry !== null) workerGraphs.set(entry, chunks);
    },
  };
}

function bundleGraph(): Plugin {
  const chunks: GraphChunk[] = [];
  const assets: { file: string }[] = [];
  return {
    name: "agi-bundle-graph",
    apply: "build",
    buildStart() {
      rmSync(BUNDLE_GRAPH_PATH, { force: true });
      workerGraphs.clear();
      chunks.length = 0;
      assets.length = 0;
    },
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk") {
          chunks.push({
            file: output.fileName,
            isEntry: output.isEntry,
            imports: output.imports,
            dynamicImports: output.dynamicImports,
            css: [...(output.viteMetadata?.importedCss ?? [])],
            modules: output.moduleIds.map(local),
          });
        } else {
          assets.push({ file: output.fileName });
        }
      }
    },
    // Written at closeBundle: the worker sub-bundles' own generateBundle —
    // which Vite drives lazily while the main bundle emits — has run by
    // then, so workerGraphs holds every worker's complete chunk graph.
    closeBundle() {
      mkdirSync(dirname(BUNDLE_GRAPH_PATH), { recursive: true });
      writeFileSync(
        BUNDLE_GRAPH_PATH,
        JSON.stringify({ chunks, assets, workers: Object.fromEntries(workerGraphs) }, null, 1),
      );
    },
  };
}

/**
 * Stamps `<meta name="agi-build">` into index.html: the commit SHA CI builds
 * (GITHUB_SHA), or `local` for any other build. scripts/verify-deploy.ts
 * compares it with the deployed commit. It holds nothing but the public commit
 * id, so one commit always builds the same page.
 */
function buildIdentity(): Plugin {
  const commit = process.env["GITHUB_SHA"];
  if (commit !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit))
    throw new Error(`GITHUB_SHA is not a commit id: ${JSON.stringify(commit)}`);
  return {
    name: "agi-build-identity",
    transformIndexHtml: () => [
      { tag: "meta", attrs: { name: "agi-build", content: commit ?? "local" }, injectTo: "head" },
    ],
  };
}

/**
 * Browser-test servers (`--mode test`) pre-bundle dependencies afresh at every
 * start, into a cache of their own port. Vite keys its dependency cache on the
 * lockfile and this config only, so a cache left by an older checkout lacks a
 * package import the current source added; the server then finds it while
 * tests run, bundles again and reloads every open page, and module requests
 * already in flight fail with 504 Outdated Optimize Dep. A cache per port also
 * keeps two servers in one checkout, and the development server, from
 * replacing each other's files. No later run reads it, so the server removes it
 * on the way out; Playwright stops the server with SIGTERM to leave time for that.
 */
function testServerDependencies(): Plugin {
  let enabled = false;
  return {
    name: "agi-test-server-dependencies",
    apply: "serve",
    configResolved(config) {
      enabled = config.mode === "test";
    },
    configureServer({ config }) {
      if (!enabled) return;
      process.once("exit", () => rmSync(config.cacheDir, { recursive: true, force: true }));
      // Ctrl-C ends a process without its exit listeners.
      process.once("SIGINT", () => process.exit(130));
    },
    config(config, { mode }) {
      if (mode !== "test") return;
      return {
        cacheDir: `node_modules/.vite-test/${config.server?.port ?? "default"}`,
        optimizeDeps: { force: true },
        // Playwright runs against a fixed checkout. A late watcher event under
        // load otherwise hot-reloads pages mid-test with no file changed. The
        // manual hot-reload check (e2e/manual/hmr-resume.mjs) keeps watching.
        ...(process.env["AGI_E2E_NO_WATCH"] === "1" ? { server: { watch: null } } : {}),
      };
    },
  };
}

/** A worker entry as Vite's dev server rewrites `new Worker(new URL(…, import.meta.url))`. */
const DEV_WORKER_URL = /"([^"]+[?&]worker_file&type=\w+)"/g;

/** The most walks one warm-up makes; a graph still changing after them stops the server. */
const WARMUP_PASSES = 5;

/**
 * Transforms the client's whole module graph, from the page entry through
 * every static and dynamic import and every module worker. A dependency
 * found during a walk can make the optimizer bundle again and invalidate
 * every cached transform, so the walk repeats until one pass transforms
 * nothing new. A module that fails to transform is left for its first
 * request to report. Returns the modules the last pass found uncached,
 * which is none once a pass settles.
 */
async function transformModuleGraph(
  environment: DevEnvironment,
  entry: string,
): Promise<{ modules: number; passes: number; uncached: string[] }> {
  for (let pass = 1; ; pass++) {
    const seen = new Set<string>();
    const uncached: string[] = [];
    const visit = async (url: string): Promise<void> => {
      if (seen.has(url)) return;
      seen.add(url);
      const cached = (await environment.moduleGraph.getModuleByUrl(url))?.transformResult;
      const result = await environment.transformRequest(url).catch(() => null);
      if (result === null) return;
      const module = await environment.moduleGraph.getModuleByUrl(url);
      if (!cached && module?.transformResult) uncached.push(url);
      const workers = [...result.code.matchAll(DEV_WORKER_URL)].map((match) => match[1]!);
      const imported = [...(module?.importedModules ?? [])].map((child) => child.url);
      await Promise.all([...imported, ...workers].map(visit));
    };
    await visit(entry);
    if (uncached.length === 0 || pass === WARMUP_PASSES)
      return { modules: seen.size, passes: pass, uncached };
  }
}

/**
 * Browser-test servers (`--mode test`) transform the client before they
 * answer any request. The dev server otherwise transforms each module on its
 * first request, so the first tests of a run, started together on every
 * worker while the rest of a gate loads the machine, wait several times
 * longer for a page, a game boot or Create than every later test.
 * Playwright waits for the first answer before it starts a worker.
 */
function testServerWarmup(): Plugin {
  let enabled = false;
  return {
    name: "agi-test-server-warmup",
    apply: "serve",
    configResolved(config) {
      enabled = config.mode === "test";
    },
    configureServer(server) {
      const httpServer = server.httpServer;
      if (!enabled || httpServer === null) return;
      const warm = new Promise<void>((resolve) => {
        httpServer.once("listening", () => {
          const started = performance.now();
          transformModuleGraph(server.environments.client, "/src/main.ts")
            .then(({ modules, passes, uncached }) => {
              const seconds = ((performance.now() - started) / 1000).toFixed(1);
              if (uncached.length === 0) {
                server.config.logger.info(
                  `[warmup] ${modules} modules in ${seconds}s, ${passes} passes`,
                  { timestamp: true },
                );
                resolve();
                return;
              }
              // Requests stay held: a server released with an invalidated graph
              // is the cold start this warm-up exists to prevent.
              server.config.logger.error(
                `[warmup] the module graph still changed after ${passes} passes (${seconds}s); ` +
                  `${uncached.length} modules were uncached in the last pass:\n  ${uncached.join("\n  ")}`,
                { timestamp: true },
              );
              process.exit(1);
            })
            .catch((error: unknown) => {
              server.config.logger.warn(`[warmup] stopped early: ${String(error)}`, {
                timestamp: true,
              });
              resolve();
            });
        });
      });
      server.middlewares.use((_request, _response, next) => {
        void warm.then(() => next());
      });
    },
  };
}

/**
 * AI settings checks a new key with its provider. The Playwright server answers that itself, so a
 * test that saves a placeholder never reaches a provider; a test about the check routes its own.
 */
function testServerModelLists(): Plugin {
  let enabled = false;
  return {
    name: "agi-test-model-lists",
    apply: "serve",
    configResolved(config) {
      enabled = config.mode === "test";
    },
    configureServer(server) {
      if (!enabled) return;
      server.middlewares.use((req, res, next) => {
        if (!/^\/api\/(openai|anthropic|gemini)\/v1(beta)?\/models\?/.test(req.url ?? ""))
          return next();
        res.setHeader("Content-Type", "application/json");
        res.end("{}");
      });
    },
  };
}

export default defineConfig({
  plugins: [
    vue(),
    fixtureServer(),
    devProviderKeys(),
    bundleGraph(),
    buildIdentity(),
    testServerModelLists(),
    testServerDependencies(),
    testServerWarmup(),
  ],
  // Discover the lazy editor's dependencies before a browser connects. Finding
  // them on first Studio open otherwise makes Vite reload the authoring page.
  // This prebundles dependencies on the server; Play still loads no editor code.
  optimizeDeps: { entries: ["index.html", "src/studio/logic/monacoLanguage.ts"] },
  server: {
    // Serve engine modules, adventure templates and hoisted package assets.
    fs: {
      allow: [
        import.meta.dirname,
        join(import.meta.dirname, "../src"),
        join(import.meta.dirname, "../games"),
        join(import.meta.dirname, "../node_modules"),
      ],
    },
    proxy: {
      "/api/openai": {
        target: "https://api.openai.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/openai/, ""),
      },
      "/api/anthropic": {
        target: "https://api.anthropic.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/anthropic/, ""),
      },
      "/api/gemini": {
        target: "https://generativelanguage.googleapis.com",
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api\/gemini/, ""),
      },
    },
  },
  worker: {
    format: "es",
    plugins: () => [workerBundleGraph()],
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // A worker's entry chunk must stay a side-effect endpoint:
            // WebKit module workers re-evaluate the entry's chunk when a
            // lazily imported chunk statically imports it back (the worker's
            // main-script record is not reused as a module record), so the
            // entry's `self.onmessage` would rebind to a second context —
            // proven: engine.worker evaluated twice, later commands answered
            // by inert hooks (debugError notAttached). Every module on the
            // entry's static chain goes to `worker-shared` — side-effect
            // free, so a re-evaluation is harmless — while the `*.worker.ts`
            // entry file itself keeps its chunk (and its side effects) to
            // itself. check-bundle-budget asserts the endpoint property on
            // the emitted graph.
            {
              name: "worker-shared",
              tags: ["$initial"],
              test: (id: string) => !/\.worker\.ts$/.test(id),
            },
          ],
        },
      },
    },
  },
});
