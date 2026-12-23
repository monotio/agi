// A tab left open across a release loads parts that are gone from the site. Only
// the built app loads by hashed file name, so this runs against it.
import { test, expect, type Page } from "@playwright/test";
import { DEADLINES } from "../e2e/deadlines.ts";

/** Play the tutorial, then make the Create workspace's file missing and open Create. */
async function openCreateWithAMissingPart(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (globalThis as { __AGI_SKIP_GPU_STAGE__?: boolean }).__AGI_SKIP_GPU_STAGE__ = true;
  });
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await expect(page.getByTestId("input-line")).toBeVisible({ timeout: DEADLINES.project });
  await page.route("**/assets/CreateWorkspace-*.js", (route) => route.fulfill({ status: 404 }));
  await page.getByRole("radio", { name: "Create", exact: true }).click();
}

/** The site's page, as fetched after a newer release replaced the entry script. */
async function releaseNewerBuild(page: Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/",
    async (route) => {
      if (route.request().resourceType() !== "fetch") return route.fallback();
      const served = await route.fetch();
      const body = (await served.text()).replace(/index-[\w-]+\.js/, "index-newer.js");
      await route.fulfill({ response: served, body });
    },
  );
}

test("a part gone after a release says a new version is ready and reloads", async ({ page }) => {
  await releaseNewerBuild(page);
  await openCreateWithAMissingPart(page);
  const notice = page.getByTestId("stale-version-notice");
  await expect(notice).toContainText("A new version is ready.");
  await page.screenshot({
    path: test.info().outputPath("new-version.png"),
    animations: "disabled",
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(notice).toBeInViewport({ ratio: 1 });
  await page.screenshot({
    path: test.info().outputPath("new-version-phone.png"),
    animations: "disabled",
  });
  await page.evaluate(() => ((window as { beforeReload?: true }).beforeReload = true));
  await page.getByTestId("stale-version-reload").click();
  await expect
    .poll(() => page.evaluate(() => (window as { beforeReload?: true }).beforeReload ?? false))
    .toBe(false);
});

test("a part that fails on the same release never claims a new version", async ({ page }) => {
  await openCreateWithAMissingPart(page);
  const notice = page.getByTestId("stale-version-notice");
  await expect(notice).toContainText(
    "Part of the app did not load. Check your connection, then reload.",
  );
  await expect(notice).not.toContainText("new version");
  await page.screenshot({ path: test.info().outputPath("not-loaded.png"), animations: "disabled" });
  await notice.getByRole("button", { name: "Close", exact: true }).click();
  await expect(notice).toBeHidden();
});

test("Reload stays on the page while the site cannot be reached", async ({ page }) => {
  await openCreateWithAMissingPart(page);
  const notice = page.getByTestId("stale-version-notice");
  await expect(notice).toBeVisible();
  await page.route(
    (url) => url.pathname === "/",
    (route) => route.abort(),
  );
  await page.getByTestId("stale-version-reload").click();
  await expect(page.getByTestId("stale-version-problem")).toHaveText(
    "The site can't be reached. Check your connection, then try Reload again.",
  );
});
