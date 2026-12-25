import { test, expect } from "./test.ts";
import { enterCreateMode, isolateStorage, openWorkspaceView, waitForRoom } from "./engineProbe.ts";
import { buildTutorial } from "../../games/adventure-department/game.ts";
import { openContainer } from "../../src/container/container.ts";

test("VIEW context is reachable in Focus with room preview and game pacing", async ({ page }) => {
  await page.setViewportSize({ width: 1063, height: 815 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  const studio = await openWorkspaceView(page, 0, false);
  await expect(studio.getByTestId("view-usage")).toBeVisible();
  const preview = studio.getByTestId("view-preview");
  await expect(preview).toBeVisible();
  await preview.scrollIntoViewIfNeeded();
  await expect(preview).toBeInViewport();
  await expect(preview.getByRole("radio", { name: "Game", exact: true })).toHaveAttribute(
    "title",
    /hero changes pose every 6 game ticks/,
  );
  await expect(studio.getByTestId("view-room-preview")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("view-context.png") });
});

test("Focus never makes a VIEW's cel smaller or hides its preview", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  const studio = await openWorkspaceView(page, 0);
  const cel = studio.locator(".view-studio__canvas canvas").first();
  const beside = (await cel.boundingBox())!;
  const focus = page.getByTestId("workspace-focus");
  await focus.click();
  await expect(focus).toHaveAttribute("aria-pressed", "true");
  await expect(studio.getByTestId("view-preview")).toBeVisible();
  await expect
    .poll(async () => (await cel.boundingBox())!.height)
    .toBeGreaterThanOrEqual(beside.height);
});

for (const [width, height] of [
  [390, 844],
  [844, 390],
] as const)
  test(`the first pixel on a ${width}×${height} phone leaves the cel large and still @phone`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await isolateStorage(page);
    await page.goto("/");
    await page.getByTestId("catalog-play-adventure-department").click();
    await waitForRoom(page, 1, { coldBoot: true });
    await enterCreateMode(page);
    await page.getByTestId("workspace-parts").click();
    await page.getByTestId("part-view:0").click();
    const studio = page.getByTestId("view-studio").filter({ visible: true });
    const cel = studio.locator(".view-studio__canvas canvas").first();
    // The apprentice is 10 by 32 pixels, and large enough to aim at.
    await expect(cel).toHaveAccessibleName(/10 by 32 pixels/);
    await expect.poll(async () => (await cel.boundingBox())!.height).toBeGreaterThanOrEqual(72);
    const before = (await cel.boundingBox())!;
    expect(before.y + before.height).toBeLessThanOrEqual(height);
    // The middle of column 5, row 16: a click on the line between two pixels takes either.
    const pixel = [
      before.x + (before.width * 5.5) / 10,
      before.y + (before.height * 16.5) / 32,
    ] as const;
    await page.mouse.click(...pixel);
    await expect(studio.getByTestId("view-mirror-text")).toHaveText("Loop 0 is its own copy now");
    expect(await cel.boundingBox()).toEqual(before);
    // A notice leaves the cel still too: the pipette names the colour it picked.
    await page.keyboard.press("i");
    await page.mouse.click(...pixel);
    const notice = page.getByTestId("studio-notice");
    await expect(notice).toBeVisible();
    expect(await cel.boundingBox()).toEqual(before);
    await page.getByTestId("studio-notice-close").click();
    await expect(notice).toHaveCount(0);
    expect(await cel.boundingBox()).toEqual(before);
  });

test("a cel sheet opens its staged changes in the workspace VIEW editor", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await page.evaluate(async () => {
    const path = "/src/references/referenceUploadState.ts";
    const { referenceUpload } = await import(path);
    referenceUpload.open = true;
  });
  const upload = page.getByTestId("reference-upload");
  await expect(upload).toBeVisible();
  await upload.getByTestId("reference-kind-character").click();
  await upload.getByTestId("reference-poses").fill("4");
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 32;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 64, 32);
    ctx.fillStyle = "red";
    for (let pose = 0; pose < 4; pose++) ctx.fillRect(pose * 16 + 4, 4, 8, 28);
    return canvas.toDataURL().split(",")[1]!;
  });
  await upload
    .getByTestId("reference-facing-right")
    .setInputFiles({ name: "hero.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await upload.getByTestId("reference-attach").click();
  await expect(upload.getByTestId("reference-preview")).toBeVisible();
  await expect(upload.getByRole("button", { name: "Keep", exact: true })).toHaveCount(0);
  const open = upload.getByTestId("reference-open-view");
  await expect(open).toBeVisible();
  await expect(open).toHaveText("Open VIEW editor");
  await open.click();
  const studio = page.getByTestId("view-studio");
  await expect(studio).toBeVisible();
  const use = studio.getByRole("button", { name: "Use VIEW", exact: true });
  await expect(use).toBeVisible();
  const bytes = await page.evaluate(() => [...window.__AGI_VIEW__!.bytes()]);
  expect(bytes.length).toBeGreaterThan(0);
  const original = openContainer(new Map(Object.entries(buildTutorial().files))).getResource(
    "view",
    0,
  )!;
  expect(bytes).not.toEqual([...original]);
  await page.screenshot({ path: test.info().outputPath("staged-view.png") });
  await use.click();
  await expect(use).toHaveCount(0);
});
