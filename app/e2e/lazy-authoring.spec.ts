import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { BUNDLE_GRAPH_PATH } from "../bundle-graph.config.ts";
import { expect, test } from "./test.ts";
import { configureAi, isolateStorage, waitForRoom } from "./engineProbe.ts";

/**
 * The AI authoring stack (app/src/agent/authoringLoader.ts) and the Studios
 * load on demand. A cold visit from Home to the tutorial's first room
 * requests none of these source modules: the agent
 * tool registry, playtest, the lazy authoring entry, the provider SDKs, and
 * any Studio code. scripts/check-bundle-budget.ts holds the production chunk
 * graph to the same line.
 */
const DEFERRED_MODULES: Record<string, RegExp> = {
  "tool registry": /^src\/agent\/tools\.ts$/,
  playtest: /^src\/agent\/playtest\.ts$/,
  "authoring stack": /^app\/src\/agent\/authoringStack\.ts$/,
  "provider SDK": /^(?:app\/)?node_modules\/(openai|@anthropic-ai\/sdk)\//,
  Studio: /^(app\/)?src\/studio\//,
};

const repository = join(import.meta.dirname, "..", "..");
const app = join(repository, "app");

/**
 * The source modules a requested script carries, relative to the repository
 * root. The production build answers from the chunk graph app/vite.config.ts
 * records beside it; the development server serves one module per request,
 * files outside app/ under /@fs/, and pre-bundled packages under
 * the server's dependency cache, named in its optimizer metadata.
 */
function modulesOf(url: URL): readonly string[] {
  const path = decodeURIComponent(url.pathname);
  if (path.startsWith("/assets/")) {
    const graph = JSON.parse(readFileSync(BUNDLE_GRAPH_PATH, "utf8")) as {
      chunks: { file: string; modules: string[] }[];
    };
    return graph.chunks.find((chunk) => `/${chunk.file}` === path)?.modules ?? [];
  }
  if (path.startsWith("/@fs/")) return [relative(repository, path.slice("/@fs".length))];
  // A test server keeps its own cache per port (app/vite.config.ts).
  const prebundled = path.match(/^\/(node_modules\/\.vite(?:-test\/[^/]+)?\/deps)\/([^/]+)$/);
  if (prebundled) {
    const [, cache, file] = prebundled;
    const { optimized } = JSON.parse(readFileSync(join(app, cache!, "_metadata.json"), "utf8")) as {
      optimized: Record<string, { file: string }>;
    };
    return Object.entries(optimized)
      .filter(([, entry]) => entry.file === file)
      .map(([id]) => `app/node_modules/${id}/`);
  }
  return [`app${path}`];
}

test("Play boots a catalog game without the AI authoring stack, and opening Agent loads it", async ({
  page,
  baseURL,
}) => {
  test.skip(
    process.env["AGI_DEPLOY_URL"] !== undefined,
    "A deployed site omits its chunk graph; the local production run and check:bundle cover the build.",
  );
  const origin = new URL(baseURL!).origin;
  await isolateStorage(page);
  const modules: string[] = [];
  const offOrigin: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (!url.protocol.startsWith("http")) return;
    if (url.origin !== origin || url.pathname.startsWith("/api/")) offOrigin.push(url.href);
    else modules.push(...modulesOf(url));
  });
  const deferred = () =>
    Object.entries(DEFERRED_MODULES).flatMap(([name, pattern]) =>
      modules.filter((module) => pattern.test(module)).map((module) => `${name}: ${module}`),
    );

  await page.goto("/");
  await expect(page.getByTestId("catalog-adventure-department").getByRole("img")).toHaveAttribute(
    "src",
    /catalog\/adventure-department\.png$/,
  );
  // Home displays the cached opening without starting an interpreter.
  expect(modules).not.toContain("games/adventure-department/game.ts");
  expect(modules.filter((module) => /(?:engine|preview)\.worker/.test(module))).toEqual([]);
  expect(deferred(), "deferred modules requested by Home").toEqual([]);
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  expect(modules).not.toContain("app/src/world/WorldPanel.vue");
  expect(deferred(), "deferred modules requested from Home to a cold Play").toEqual([]);

  // No model is connected (the stored default is OpenAI without a key), so
  // Agent opens on its connect prompt: the stack warms on the intent alone.
  await page.getByTestId("menu-agent").click();
  const bubble = page.getByTestId("workspace-agent-panel");
  await expect(bubble).toContainText("Connect your AI provider in Settings to start a task.");
  await expect(page.getByTestId("agent-message")).toBeEnabled();
  await expect(page.getByTestId("agent-send")).toBeDisabled();
  await expect
    .poll(() => modules, { timeout: 10_000 })
    .toContain("app/src/agent/workspaceAgent.ts");
  await expect
    .poll(() => modules.some((module) => /^(?:app\/)?node_modules\/openai\//.test(module)))
    .toBe(true);
  expect(
    modules.some((module) => /^(?:app\/)?node_modules\/@anthropic-ai\/sdk\//.test(module)),
  ).toBe(false);
  expect(offOrigin, "provider or cross-origin requests").toEqual([]);
});

test("the agent drawer focuses its input on each opening and Escape returns to Play", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/");
  // The built site has no test server in front of the provider, so the key check is answered here.
  await page.route("https://api.openai.com/v1/models?*", (route) => route.fulfill({ json: {} }));
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("agent-message")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
  await expect(page.locator("#game-command")).toBeFocused();
  await page.getByTestId("menu-agent").click();
  await expect(page.getByTestId("agent-message")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("workspace-agent-panel")).toBeHidden();
  await expect(page.locator("#game-command")).toBeFocused();
});

test("a late first agent drawer preserves a newer control focus @webkit-desktop", async ({
  page,
}) => {
  await isolateStorage(page);
  let waiting = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    /\/(?:src\/agent\/AgentPanel\.vue|assets\/AgentPanel-[^/]+\.js)(?:\?.*)?$/,
    async (route) => {
      waiting = true;
      await held;
      await route.continue();
    },
  );
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  try {
    await page.getByTestId("menu-agent").click();
    await expect.poll(() => waiting).toBe(true);
    const chosen = page.getByTestId("settings-menu");
    await chosen.focus();
    await expect(chosen).toBeFocused();
    release();
    await expect(page.getByTestId("agent-message")).toBeEnabled();
    await expect(chosen).toBeFocused();
  } finally {
    release();
  }
});
