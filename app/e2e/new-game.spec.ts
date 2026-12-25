import { readFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { test, expect } from "./test.ts";
import { isolateStorage, textHook, configureAi, waitForRoom } from "./engineProbe.ts";

for (const kind of ["starter", "boilerplate", "blank"] as const) {
  test(`Start building opens ${kind} in Create`, async ({ page }) => {
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await expect(page.getByRole("heading", { name: "Make a new game" })).toBeVisible();
    await expect(
      page.getByTestId("create-adventure-disclosure").getByLabel("Name", { exact: true }),
    ).toBeFocused();
    await page
      .getByTestId("create-adventure-disclosure")
      .getByLabel("Name", { exact: true })
      .fill(`My ${kind} game`);
    await page.getByTestId(`local-create-kind-${kind}`).click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await expect(page).toHaveURL(/#create\/local-/);
    if (kind === "blank") {
      await expect(page.locator(".screen").getByText("Nothing to play yet.")).toBeVisible();
    } else {
      await expect(page.getByTestId("parts-list")).toBeVisible();
      if (kind === "boilerplate") {
        await expect.poll(async () => (await textHook(page)).modal).toBe("print");
        await page.locator(".screen").click();
        await page.keyboard.press("Enter");
        await expect.poll(async () => (await textHook(page)).modal).toBe(null);
      }
      await expect.poll(async () => (await textHook(page)).room).toBe(1);
      const cycle = (await textHook(page)).cycle;
      await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
    }
    const stored = await page.evaluate(async () => {
      const storage = await import("/src/project/gameStorage.ts");
      const entry = (await storage.listStoredProjects()).find((game) =>
        game.projectId.startsWith("local-"),
      )!;
      const project = (await storage.loadAuthoredGame(entry.projectId))!;
      return {
        title: project.title,
        keys: project.workspace?.documents.map((doc) => doc.key) ?? [],
      };
    });
    expect(stored.title).toBe(`My ${kind} game`);
    expect(stored.keys.includes("logic:0")).toBe(kind !== "blank");
    expect(stored.keys.includes("view:0")).toBe(kind === "starter");
    if (kind === "blank") {
      await page.reload();
      await expect(page.locator(".screen").getByText("Nothing to play yet.")).toBeVisible();
    }
  });
}

test("AI choice reveals full editable sources and creates with the stub provider", async ({
  page,
}) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  const starter = page.getByTestId("local-create-kind-starter");
  await starter.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByTestId("local-create-kind-ai")).toBeFocused();
  await expect(page.getByTestId("local-create-kind-ai")).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText("Needs an AI key. Connect one in Settings.")).toBeVisible();
  const outline = page.getByRole("textbox", { name: "Adventure outline" });
  for (const id of ["knights-trial", "badge-of-millhaven", "mop-jockey", "polyester-nights"]) {
    await page.getByTestId(`template-${id}`).click();
    await expect(page.getByTestId("adventure-outline-preview")).toBeVisible();
    await page.getByRole("button", { name: "Edit as text", exact: true }).click();
    await expect(outline).toHaveValue(
      await readFile(new URL(`../../games/${id}/SKILL.md`, import.meta.url), "utf8"),
    );
    await page.getByRole("button", { name: "View outline", exact: true }).click();
  }
  await page.getByRole("button", { name: "Edit as text", exact: true }).click();
  await outline.fill((await outline.inputValue()) + "\n\n## Direction\nFind a blue lantern.\n");
  const edited = await outline.inputValue();
  await page.getByRole("button", { name: "View outline", exact: true }).click();
  await expect(
    page
      .getByTestId("adventure-outline-preview")
      .getByRole("heading", { name: "Direction", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("adventure-outline-preview")).toContainText("Find a blue lantern.");
  await page.getByRole("button", { name: "Edit as text", exact: true }).click();
  await expect(outline).toHaveValue(edited);
  await page.getByTestId("template-custom").click();
  await expect(page.getByRole("textbox", { name: "Your idea" })).toHaveValue("");
  await page.getByTestId("template-polyester-nights").click();
  await page.getByRole("button", { name: "Edit as text", exact: true }).click();
  await expect(outline).toHaveValue(edited);
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Lantern adventure");
  await configureAi(page, { provider: "stub" });
  await page.getByTestId("boot-game").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect(page).toHaveURL(/#create\//);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
});

for (const size of [
  { width: 1280, height: 720 },
  { width: 390, height: 844 },
]) {
  const tag = size.width === 390 ? " @phone" : "";
  test(`Create with AI shows a room that AI drew, and needs a key before anybody chooses it, at ${size.width}${tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    const card = page.getByTestId("local-create-kind-ai");
    await expect(card).toContainText("Needs an AI key");
    await expect
      .poll(() => card.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth))
      .toBe(320);
    await configureAi(page, { provider: "openai", key: "test-placeholder" });
    await expect(card).not.toContainText("Needs an AI key");
  });

  test(`Create with AI puts one's own idea first and keeps its button in view at ${size.width}${tag}`, async ({
    page,
  }) => {
    await page.setViewportSize(size);
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-ai").click();
    await expect(page.getByTestId("boot-game")).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("connect-create-ai")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`ai-brief-${size.width}.png`) });
    const ideas = page.getByRole("group", { name: "Adventure" }).getByRole("button");
    await expect(ideas.first()).toContainText("Your own idea");
    await ideas.first().click();
    // The example shows how little is enough.
    const idea = page.getByRole("textbox", { name: "Your idea" });
    await expect(idea).toHaveAttribute("placeholder", /^For example: /);
    await idea.scrollIntoViewIfNeeded();
    await expect(page.getByTestId("boot-game")).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`ai-idea-${size.width}.png`) });
  });
}

/** The middle of each of the first lines in the box, with nothing over them. */
const linesInSight = (idea: Locator, lines: number): Promise<boolean> =>
  idea.evaluate((box, count) => {
    const { left, top } = box.getBoundingClientRect();
    const { lineHeight, paddingTop } = getComputedStyle(box);
    return Array.from({ length: count }, (_, line) => line + 0.5).every(
      (line) =>
        document.elementFromPoint(
          left + 40,
          top + parseFloat(paddingTop) + line * parseFloat(lineHeight),
        ) === box,
    );
  }, lines);

for (const phone of [false, true])
  test.describe(() => {
    test.use({
      hasTouch: phone,
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 720 },
    });
    test(`${phone ? "the box for one's own idea is in sight when the form opens on a phone, and its keyboard waits for a tap @phone" : "Create with AI opens on an empty box for one's own idea, with the cursor in it"}`, async ({
      page,
    }) => {
      await isolateStorage(page);
      await page.goto("/");
      // Without an image key, the note beside the button takes the most room from the box.
      await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
      await page.goto("/#create-adventure");
      const card = page.getByTestId("local-create-kind-ai");
      await (phone ? card.tap() : card.click());
      const own = page.getByRole("group", { name: "Adventure" }).getByRole("button").first();
      await expect(own).toContainText("Your own idea");
      await expect(own).toHaveAttribute("aria-pressed", "true");
      const idea = page.getByRole("textbox", { name: "Your idea" });
      await expect(idea).toHaveValue("");
      const start = page.getByTestId("boot-game");
      await expect(start).toBeDisabled();
      if (phone) {
        await expect(own).toBeInViewport({ ratio: 1 });
        await expect(page.getByText("Your idea", { exact: true })).toBeInViewport({ ratio: 1 });
        await expect.poll(() => linesInSight(idea, 2)).toBe(true);
        // The page has the same order as the screen: the card, its box, then the other ideas.
        const stops = page
          .getByTestId("local-create-form")
          .locator(".ai-pick :is(button, textarea)");
        await expect(stops.nth(1)).toHaveAttribute("aria-label", "Your idea");
        const tops = await stops.evaluateAll((all) =>
          all.map((stop) => stop.getBoundingClientRect().top),
        );
        expect(tops).toEqual(tops.toSorted((a, b) => a - b));
        // The cursor would come with the box, so two frames later it is not coming.
        await page.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        await expect(idea).not.toBeFocused();
        await page.screenshot({ path: test.info().outputPath("own-idea-first-390.png") });
        await own.tap();
      }
      await expect(idea).toBeFocused();
      if (!phone)
        await page.screenshot({ path: test.info().outputPath("own-idea-first-1280.png") });
      await page.keyboard.type("   ");
      await expect(start).toBeDisabled();
      await page.keyboard.type("A lamp goes missing.");
      await expect(start).toBeEnabled();
    });
  });

for (const note of [false, true])
  test(`one's own idea stays in sight on a phone while somebody writes it, ${note ? "with" : "without"} the image key note @phone`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await isolateStorage(page);
    await page.goto("/");
    await configureAi(page, { provider: note ? "anthropic" : "openai", key: "test-placeholder" });
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-ai").click();
    await expect(page.getByTestId("create-ai-images")).toHaveCount(note ? 1 : 0);
    const own = page.getByTestId("template-custom");
    const idea = page.getByRole("textbox", { name: "Your idea" });
    const picture = (name: string) =>
      page.screenshot({
        path: test.info().outputPath(`idea-${name}${note ? "-note" : ""}.png`),
        animations: "disabled",
      });
    await own.click();
    await expect(idea).toBeFocused();
    // The example takes three lines.
    await expect.poll(() => linesInSight(idea, 3)).toBe(true);
    await expect(page.getByTestId("boot-game")).toBeInViewport({ ratio: 1 });
    await picture("844");
    await page.keyboard.type("I am a lighthouse keeper and the lamp is gone.");
    // An open keyboard leaves about half the height.
    await page.setViewportSize({ width: 390, height: 460 });
    await page.keyboard.type(" A gull knows where it went.");
    await picture("typing-460");
    await expect.poll(() => linesInSight(idea, 2)).toBe(true);
    await page.getByTestId("boot-game").scrollIntoViewIfNeeded();
    await expect(page.getByTestId("boot-game")).toBeInViewport({ ratio: 1 });
    // The same holds where the screen is that low from the start.
    await page.getByTestId("template-knights-trial").click();
    await own.click();
    await expect(idea).toBeFocused();
    await expect.poll(() => linesInSight(idea, 3)).toBe(true);
    await picture("460");
  });

test("a game that AI could not finish comes back to its filled-in form", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.route("**/api/openai/v1/responses", (route) =>
    route.fulfill({
      status: 400,
      json: { error: { message: "mocked refusal", type: "invalid_request_error" } },
    }),
  );
  await page.goto("/");
  await configureAi(page, { provider: "openai", key: "test-placeholder" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-ai").click();
  await page.getByTestId("template-custom").click();
  await page.getByTestId("local-create-title").fill("Lantern Bay");
  const idea = page.getByTestId("custom-adventure-input");
  await idea.fill("A lighthouse keeper loses the light.");
  for (let attempt = 0; attempt < 2; attempt++) {
    const request = page.waitForRequest("**/api/openai/v1/responses");
    await page.getByTestId("boot-game").click();
    const sent = JSON.stringify((await request).postDataJSON());
    expect(sent).toContain("# Lantern Bay");
    expect(sent).toContain("A lighthouse keeper loses the light.");
    await expect(page.getByTestId("error-panel")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("local-create-title")).toHaveValue("Lantern Bay");
    await expect(idea).toHaveValue("A lighthouse keeper loses the light.");
    await expect(page.getByTestId("boot-game")).toBeEnabled();
  }
  await expect(page.getByTestId("error-panel")).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath("ai-failed-1280.png") });
});

test("Create with AI says who draws the art when no image key is set", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await isolateStorage(page);
  await page.goto("/");
  await configureAi(page, { provider: "anthropic", key: "test-placeholder" });
  await page.goto("/#create-adventure");
  await page.getByTestId("local-create-kind-ai").click();
  const note = page.getByTestId("create-ai-images");
  await expect(note).toHaveText(
    /^Claude .+ draws the pictures\. For AI-painted pictures, add an image key\.$/,
  );
  await expect(note).toBeInViewport({ ratio: 1 });
  await page.getByRole("textbox", { name: "Your idea" }).fill("A lamp goes missing.");
  await expect(page.getByTestId("boot-game")).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath("ai-images-1280.png") });
  // The button beside it leads to the key, and the note goes once the key is there.
  await page.getByTestId("local-create-form").getByRole("button", { name: "AI settings" }).click();
  const dialog = page.getByTestId("ai-settings-dialog");
  await dialog.getByTestId("image-api-key-input").fill("image-placeholder");
  await dialog.getByTestId("ai-settings-save").click();
  await expect(dialog).toBeHidden();
  await expect(note).toHaveCount(0);
});

for (const size of [{ width: 1440, height: 900 }]) {
  test(`new game page screenshots at ${size.width}×${size.height}`, async ({ page }) => {
    await isolateStorage(page);
    await page.setViewportSize(size);
    await page.goto("/#create-adventure");
    await expect(page.getByRole("heading", { name: "Make a new game" })).toBeVisible();
    await expect(page.getByTestId("template-picture-starter")).toHaveAttribute(
      "data-rendered",
      "true",
    );
    await page.screenshot({
      path: test.info().outputPath(`starter-${size.width}x${size.height}.png`),
      animations: "disabled",
      fullPage: true,
    });
    await page.getByTestId("local-create-kind-ai").click();
    await expect(page.getByRole("textbox", { name: "Your idea" })).toBeVisible();
    await page.screenshot({
      path: test.info().outputPath(`ai-${size.width}x${size.height}.png`),
      animations: "disabled",
      fullPage: true,
    });
  });
}

test("closing the new game page returns focus to its Home trigger", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/");
  await page.getByTestId("create-adventure-toggle").click();
  await expect(page.getByTestId("local-create-title")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("create-adventure-toggle")).toBeFocused();
});

test("new game thumbnails show the Boilerplate welcome and Blank room grid", async ({ page }) => {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  const boilerplate = page.getByTestId("template-picture-boilerplate");
  await expect(boilerplate).toHaveAttribute("data-rendered", "true");
  const opening = await boilerplate.evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const context = canvas.getContext("2d")!;
    const bright = (x: number, y: number, width: number, height: number) => {
      const { data } = context.getImageData(x, y, width, height);
      let count = 0;
      for (let pixel = 0; pixel < data.length; pixel += 4) if (data[pixel]! > 100) count++;
      return count;
    };
    return {
      status: bright(0, 0, 320, 8),
      welcome: bright(40, 72, 240, 64),
      background: bright(0, 32, 32, 32),
    };
  });
  expect(opening.status).toBeGreaterThan(100);
  expect(opening.welcome).toBeGreaterThan(100);
  expect(opening.background).toBe(0);
  const blank = page.getByTestId("template-picture-blank");
  await expect(blank).toHaveAttribute("data-rendered", "true");
  const grid = await blank.evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const context = canvas.getContext("2d")!;
    const pixel = (x: number, y: number) =>
      Array.from(context.getImageData(x, y, 1, 1).data).slice(0, 3);
    return {
      inside: pixel(40, 40),
      vertical: pixel(32, 40),
      horizontal: pixel(40, 32),
      frame: pixel(0, 40),
      plus: pixel(160, 84),
    };
  });
  expect(grid.vertical).not.toEqual(grid.inside);
  expect(grid.horizontal).toEqual(grid.vertical);
  expect(grid.frame).not.toEqual(grid.inside);
  expect(grid.plus).not.toEqual(grid.vertical);
});
