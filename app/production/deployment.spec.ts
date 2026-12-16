import { test, expect } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { DEADLINES } from "../e2e/deadlines.ts";
import { loseGpuStage, prepareGpuLoss, textHook } from "../e2e/engineProbe.ts";

test("bundled tutorial previews and plays on the production origin without a provider", async ({
  page,
  baseURL,
}) => {
  // Abort only cross-origin requests: the app origin itself may be https in the deployed run.
  const origin = new URL(baseURL!).origin;
  const externalRequests: string[] = [];
  await page.route(
    (url) => url.origin !== origin,
    async (route) => {
      externalRequests.push(route.request().url());
      await route.abort();
    },
  );
  // Builds ignore the browser-test flag that keeps the flat picture: players get the GPU stage.
  await prepareGpuLoss(page);
  await page.addInitScript(() => {
    (globalThis as { __AGI_SKIP_GPU_STAGE__?: boolean }).__AGI_SKIP_GPU_STAGE__ = true;
  });
  await page.goto("/");
  await expect(page.getByTestId("catalog-adventure-department").getByRole("img")).toHaveAttribute(
    "src",
    /catalog\/adventure-department\.png$/,
  );
  await expect
    .poll(() =>
      page
        .getByTestId("catalog-adventure-department")
        .getByRole("img")
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    )
    .toBe(true);
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: DEADLINES.project });
  await expect.poll(async () => (await textHook(page)).rows[2] ?? "").toContain("HELP");
  await page.getByTestId("input-line").fill("help");
  await page.getByTestId("input-line").press("Enter");
  const keys = page.getByTestId("game-keys");
  await expect(keys).toBeVisible();
  await keys.hover();
  const hint = page.getByTestId("modal-hint");
  await expect(hint).toBeVisible();
  await expect(hint).toHaveText("A message is open: press Enter to continue");
  await page.mouse.move(0, 0);
  await expect.poll(async () => (await textHook(page)).rows.join(" ")).toContain("Useful commands");
  const gpu = page.getByTestId("gpu-canvas");
  const flat = page.getByTestId("game-canvas");
  await expect(gpu).toBeVisible();
  await expect(flat).toBeHidden();
  await page.screenshot({ path: test.info().outputPath("tutorial-production.png") });

  // A lost GPU context leaves the player the same picture on the flat canvas,
  // even while the game is paused and sends no new frame.
  await page.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
  await loseGpuStage(gpu);
  await expect(flat).toBeVisible();
  await expect(gpu).toBeHidden();
  const flatColours = () =>
    flat.evaluate((canvas: HTMLCanvasElement) => {
      const pixels = canvas.getContext("2d")!.getImageData(0, 0, 320, 200).data;
      const colours = new Set<number>();
      for (let i = 0; i < pixels.length; i += 4)
        colours.add((pixels[i]! << 16) | (pixels[i + 1]! << 8) | pixels[i + 2]!);
      return colours.size;
    });
  await expect.poll(flatColours).toBeGreaterThan(3);
  await page.screenshot({ path: test.info().outputPath("tutorial-production-context-lost.png") });
  expect(externalRequests).toEqual([]);
});

test("production origin, worker and provider policy", async ({ page, request }) => {
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  // No cross-origin isolation: the app needs no special headers — any static
  // host works (docs/hosting.md).
  expect(response?.headers()["cross-origin-opener-policy"]).toBeUndefined();
  expect(response?.headers()["cross-origin-embedder-policy"]).toBeUndefined();
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("https://api.openai.com");
  expect(policy).toContain("https://api.anthropic.com");
  expect(policy).toContain("https://generativelanguage.googleapis.com");
  expect(policy).not.toContain("unsafe-eval");
  await expect(page.getByRole("heading", { name: "AGI IS HERE." })).toBeVisible();
  await expect(page.getByTestId("installed-game-select")).toBeHidden();
  const script = await page.locator('script[type="module"]').getAttribute("src");
  expect(script).toMatch(/^\/assets\//);
  const scriptResponse = await request.get(script!);
  expect(scriptResponse.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  const source = await scriptResponse.text();
  const workerPath = source.match(/\/assets\/engine\.worker-[^"'`]+\.js/)?.[0];
  expect(workerPath, "production worker asset is bundled beneath /assets/").toBeTruthy();
  const workerResponse = await request.get(workerPath!);
  expect(workerResponse.ok()).toBe(true);
  expect(workerResponse.headers()["content-type"]).toMatch(/javascript/);
  expect(workerResponse.headers()["cache-control"]).toBe("public, max-age=31536000, immutable");
  const container = createContainer();
  container.putResource(
    "logic",
    0,
    assembleLogic('display(5, 2, "Production worker ready."); return;', { dictionary: new Map() })
      .payload,
  );
  const profile = await page.evaluate(
    async ({ url, files }) => {
      const worker = new Worker(url, { type: "module" });
      try {
        // wall-clock: bounds worker startup failure; success resolves on boot and render events.
        return await new Promise<string>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Worker did not boot and render")),
            10000,
          );
          let profile: string | null = null;
          let rendered = false;
          worker.onerror = () => {
            clearTimeout(timeout);
            reject(new Error("Worker failed to load"));
          };
          worker.onmessage = ({ data }) => {
            if (data.type === "error") {
              clearTimeout(timeout);
              reject(new Error(data.message));
            }
            if (data.type === "booted") profile = data.profile;
            if (data.type === "frame") rendered = data.text.some((cell: number) => cell !== 0);
            if (profile && rendered) {
              clearTimeout(timeout);
              resolve(profile);
            }
          };
          worker.postMessage({ type: "boot", files, words: [] });
        });
      } finally {
        worker.terminate();
      }
    },
    { url: workerPath!, files: Object.fromEntries(container.files) },
  );
  expect(profile).toBe("2.936");
  expect((await request.get("/fixtures/kq1/LOGDIR")).status()).toBe(404);
  const catalog = await request.get("/catalog.json");
  expect(catalog.ok()).toBe(true);
  expect(await catalog.json()).toMatchObject({ format: "monotio.agi.catalog", version: 1 });
});
