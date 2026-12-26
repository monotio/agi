import type { Page, Locator } from "@playwright/test";
import { test, expect } from "./test.ts";
import {
  isolateStorage,
  editFromCard,
  savedGameCard,
  workspaceUpdated,
  textHook,
} from "./engineProbe.ts";
import { clickContextAction, workspaceDocument } from "./workspaceShared.ts";
import { decodePng } from "../../scripts/png.ts";

async function start(page: Page, onHome?: () => Promise<void>): Promise<void> {
  await isolateStorage(page);
  await page.goto("/");
  await page.evaluate(async () => {
    const { prepareLocalProject } = await import("/src/project/localProject.ts");
    await prepareLocalProject({ title: "Sunny clearing", kind: "starter" }).save();
  });
  await page.reload();
  await onHome?.();
  await editFromCard(page, savedGameCard(page, "Sunny clearing"));
  await expect(page.getByTestId("workspace-context")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
}
async function open(page: Page, name: string) {
  if (page.viewportSize()!.width <= 600) {
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    if (await edit.isVisible()) await edit.click();
  }
  const testId = (
    {
      "Place hero": "room-action-place-ego",
      "Answer a sentence": "room-action-response",
      Door: "room-action-door",
      "Play a sound when…": "room-action-play-sound",
    } as Record<string, string>
  )[name]!;
  await clickContextAction(page, testId);
  const form = page.getByTestId("workspace-guided-form");
  // A door starts on the game; its form appears once the draw ends.
  if (name !== "Door") await expect(form).toBeVisible();
  return form;
}
async function addRoom(page: Page, name: string): Promise<void> {
  await parts(page);
  await page.getByRole("button", { name: "Add a room", exact: true }).click();
  const rename = page.getByTestId("room-rename-input");
  await expect(rename).toBeVisible();
  await rename.fill(name);
  await rename.press("Enter");
  await workspaceUpdated(page);
}
async function parts(page: Page): Promise<void> {
  const show = page.getByTestId("workspace-show-game");
  if (await show.isVisible()) await show.click();
  if (!(await page.getByTestId("parts-list").isVisible()))
    await page.getByRole("button", { name: "Parts", exact: true }).click();
  await expect(page.getByTestId("parts-list")).toBeVisible();
}
async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({
    path: test.info().outputPath(`${name}-after.png`),
    animations: "disabled",
  });
}
async function messagePixels(preview: Locator): Promise<void> {
  await expect(preview).toBeVisible();
  await preview.scrollIntoViewIfNeeded();
  expect((await preview.boundingBox())!.width).toBeLessThanOrEqual(480);
  await expect(preview).toHaveAttribute("data-ready", "true");
  await expect
    .poll(async () => {
      const { rgba } = decodePng(await preview.screenshot());
      let white = 0;
      for (let index = 0; index < rgba.length; index += 4)
        if (rgba[index]! > 235 && rgba[index + 1]! > 235 && rgba[index + 2]! > 235) white++;
      return white;
    })
    .toBeGreaterThan(1000);
}

/** A lost GPU canvas shows the browser's grey broken-canvas mark; a drawn preview has colour. */
async function colourPixels(preview: Locator): Promise<void> {
  await expect
    .poll(async () => {
      const { rgba } = decodePng(await preview.screenshot());
      let colour = 0;
      for (let index = 0; index < rgba.length; index += 4) {
        const channels = [rgba[index]!, rgba[index + 1]!, rgba[index + 2]!];
        if (Math.max(...channels) - Math.min(...channels) > 80) colour++;
      }
      return colour;
    })
    .toBeGreaterThan(1000);
}

for (const [width, height] of [
  [1063, 815],
  [1440, 900],
  [390, 844],
] as const) {
  test(`guided visual sentences and dock placement at ${width}${width === 1440 ? " @webkit-desktop" : width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await start(page);
    const before = await workspaceDocument(page, "logic:1");
    let form = await open(page, "Place hero");
    await shot(page, `${width}-Place-hero`);
    await form.getByRole("button", { name: "Pick spot in game", exact: true }).click();
    const overlay = page.getByTestId("guided-placement");
    await expect(overlay).toBeVisible();
    await overlay.hover({ position: { x: 4, y: 4 } });
    const box = (await overlay.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.65);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (90.85 / 160), box.y + box.height * (148.85 / 200), {
      steps: 4,
    });
    await page.mouse.up();
    await shot(page, `${width}-Hero-drag`);
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    await expect(form).toBeVisible();
    await form.getByText("Show code", { exact: true }).click();
    const code = form.getByTestId("guided-code-preview");
    await expect(code).toBeVisible();
    await expect(code).toContainText("position(o0, 90, 140)");
    await form.getByRole("button", { name: "Update hero", exact: true }).click();
    await expect(form).toBeHidden();
    await workspaceUpdated(page);
    expect(await workspaceDocument(page, "logic:1")).toContain("position(o0, 90, 140)");
    await page.getByTestId("workspace-undo").click();
    await workspaceUpdated(page);
    expect(await workspaceDocument(page, "logic:1")).toBe(before);

    form = await open(page, "Answer a sentence");
    await form.getByLabel("When the player types…", { exact: true }).fill("look at sun");
    await form
      .getByLabel("The game says…", { exact: true })
      .fill("The sun shines above the clearing.");
    const preview = form.getByRole("img", { name: "Game message preview" });
    await expect(preview).toBeVisible();
    await messagePixels(preview);
    await shot(page, `${width}-Response`);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();

    await addRoom(page, "Moonlit grove");
    await parts(page);
    await page.getByTestId("part-room:1:logic").click();
    form = await open(page, "Door");
    // A door starts on the game: drag the box where the hero leaves, then Done.
    await expect(overlay).toBeVisible();
    await overlay.hover({ position: { x: 4, y: 4 } });
    const doorBox = (await overlay.boundingBox())!;
    await page.mouse.move(
      doorBox.x + doorBox.width * (128.85 / 160),
      doorBox.y + doorBox.height * (120.85 / 200),
    );
    await page.mouse.down();
    await page.mouse.move(doorBox.x + doorBox.width * 0.99, doorBox.y + doorBox.height * 0.8, {
      steps: 4,
    });
    await page.mouse.up();
    await shot(page, `${width}-Door-drag`);
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    await expect(form).toBeVisible();
    await form
      .getByRole("group", { name: "Destination room", exact: true })
      .getByRole("button", { name: /Moonlit grove/ })
      .click();
    await form.getByRole("button", { name: "Hero arrives here", exact: true }).click();
    await expect(overlay).toBeVisible();
    await expect(overlay.getByRole("img", { name: "Destination room", exact: true })).toBeVisible();
    await overlay.focus();
    await page.keyboard.press("ArrowLeft");
    await overlay.getByRole("button", { name: "Done", exact: true }).click();
    await expect(form).toBeVisible();
    await shot(page, `${width}-Door`);
    await form.getByText("Show code", { exact: true }).click();
    const doorPreview = form.getByTestId("guided-code-preview");
    await expect(doorPreview).toBeVisible();
    await expect(doorPreview).toContainText("new.room(2)");
    await form.getByRole("button", { name: "Add", exact: true }).click();
    await expect(form).toBeHidden();
    await workspaceUpdated(page);
    // Arrival starts at its own position (80,140); ArrowLeft moves it one cell.
    expect(await workspaceDocument(page, "logic:2")).toContain("position(o0, 79, 140)");
    await page.getByTestId("workspace-undo").click();
    await workspaceUpdated(page);
    expect(await workspaceDocument(page, "logic:1")).toBe(before);

    form = await open(page, "Play a sound when…");
    await form.getByLabel("When the player types…", { exact: true }).fill("ring the bell");
    await form.getByRole("button", { name: "Discovery", exact: true }).click();
    await shot(page, `${width}-Play-sound`);
    await form.getByRole("button", { name: "Add", exact: true }).scrollIntoViewIfNeeded();
    await expect(form.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    await shot(page, `${width}-Play-sound-code`);
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await parts(page);
    await page.getByTestId("part-words").click();
    const words = page.getByTestId("workspace-words-editor").filter({ visible: true });
    await expect(words).toBeVisible();
    await words.getByLabel("A sentence a player might type").fill("look at sun");
    await words.getByRole("button", { name: "Teach “sun”…", exact: true }).click();
    const teach = words.getByRole("form", { name: "Teach sun", exact: true });
    await expect(teach).toBeVisible();
    await teach
      .getByLabel("The game says…", { exact: true })
      .fill("The sun shines above the clearing.");
    await messagePixels(teach.getByRole("img", { name: "Game message preview" }));
    await shot(page, `${width}-Teach`);
    await teach.getByRole("button", { name: "Add", exact: true }).scrollIntoViewIfNeeded();
    await expect(teach.getByRole("button", { name: "Add", exact: true })).toBeVisible();
    await shot(page, `${width}-Teach-code`);
    await parts(page);
    await page.getByTestId("part-sound:1").click();
    const sound = page.getByTestId("workspace-sound").filter({ visible: true });
    await expect(sound).toBeVisible();
    await sound.getByRole("button", { name: "Choose preset", exact: true }).click();
    const recipes = sound.getByRole("group", { name: "New sound from a recipe", exact: true });
    await expect(recipes).toBeVisible();
    await expect(
      recipes.getByRole("button", { name: "Play Discovery", exact: true }),
    ).toBeVisible();
    await shot(page, `${width}-Sound-preset`);
  });
}

for (const [width, height] of [
  [1280, 720],
  [390, 844],
] as const) {
  test(`an answer is previewed in the room it is written for at ${width}${width === 390 ? " @phone" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await start(page);
    await addRoom(page, "Moonlit grove");
    /** The preview's bottom left corner, beside the message: grass in the meadow, bare in a new room. */
    const corner = async (part: string, name: string) => {
      await parts(page);
      await page.getByTestId(part).click();
      const form = await open(page, "Answer a sentence");
      await form.getByLabel("The game says…", { exact: true }).fill("The wind sings here.");
      const preview = form.getByRole("img", { name: "Game message preview" });
      await messagePixels(preview);
      await shot(page, `${width}-${name}`);
      const { width: columns, height: rows, rgba } = decodePng(await preview.screenshot());
      const at = (Math.round(rows * 0.85) * columns + Math.round(columns * 0.05)) * 4;
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      return [...rgba.subarray(at, at + 3)];
    };
    const room = (await textHook(page)).room;
    expect(await corner("part-room:2:logic", "Answer-new-room")).toEqual([255, 255, 255]);
    expect(await corner("part-room:1:logic", "Answer-meadow")).not.toEqual([255, 255, 255]);
    // The running game stood in one room all along.
    expect((await textHook(page)).room).toBe(room);
  });
}

for (const [width, height] of [[1440, 900]] as const) {
  test(`message preview with WebGL2 unavailable at ${width} @webkit-desktop`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        ...args: Parameters<typeof original>
      ) {
        if (args[0] === "webgl2" && this.getAttribute("aria-label") === "Game message preview")
          return null;
        return original.apply(this, args);
      } as typeof original;
    });
    await start(page);
    const form = await open(page, "Answer a sentence");
    await form
      .getByLabel("The game says…", { exact: true })
      .fill("The sun shines above the clearing.");
    const preview = form.getByRole("img", { name: "Game message preview" });
    await expect(preview).toBeVisible();
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: test.info().outputPath(`${width}-fallback.png`),
      animations: "disabled",
    });
    await messagePixels(preview);
    await form.getByLabel("The game says…", { exact: true }).fill("Hello from your game.");
    await messagePixels(preview);
  });
}

test("message preview draws a fallback when the renderer fails after WebGL2 starts", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 1063, height: 815 });
  await page.addInitScript(() => {
    const original = WebGL2RenderingContext.prototype.getParameter;
    WebGL2RenderingContext.prototype.getParameter = function (
      this: WebGL2RenderingContext,
      ...args: Parameters<typeof original>
    ) {
      const canvas = this.canvas as HTMLCanvasElement;
      if (canvas.getAttribute?.("aria-label") === "Game message preview")
        throw new Error("Renderer initialization failed");
      return original.apply(this, args);
    } as typeof original;
  });
  await start(page);
  const form = await open(page, "Answer a sentence");
  await form
    .getByLabel("The game says…", { exact: true })
    .fill("The sun shines above the clearing.");
  const preview = form.getByRole("img", { name: "Game message preview" }).filter({ visible: true });
  await expect(preview).toBeVisible();
  await preview.scrollIntoViewIfNeeded();
  await messagePixels(preview);
  expect(errors).toEqual([]);
});

// A GPU reset, sleep and wake, or a driver update drops every GPU context on the page; the message
// preview then draws on the flat canvas, the same way the play stage falls back.
test("message preview keeps drawing after the GPU drops its context @webkit-desktop", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await start(page);
  const form = await open(page, "Answer a sentence");
  const says = form.getByLabel("The game says…", { exact: true });
  await says.fill("Hello from your game.");
  const preview = form.getByRole("img", { name: "Game message preview" });
  await messagePixels(preview);
  const first = Buffer.from(decodePng(await preview.screenshot()).rgba);
  await preview
    .locator("canvas")
    .first()
    .evaluate(async (canvas: HTMLCanvasElement) => {
      const lost = new Promise((resolve) => canvas.addEventListener("webglcontextlost", resolve));
      canvas.getContext("webgl2")!.getExtension("WEBGL_lose_context")!.loseContext();
      await lost;
    });
  await says.fill("The sun shines above the clearing.");
  await messagePixels(preview);
  await colourPixels(preview);
  await expect
    .poll(async () => Buffer.from(decodePng(await preview.screenshot()).rgba).equals(first))
    .toBe(false);
  expect(errors).toEqual([]);
});

// The context can also be lost while the renderer starts, before the preview listens for it: the
// browser's context-lost event reaches the renderer as soon as the renderer starts listening.
test("message preview draws a picture when the GPU drops its context while starting @webkit-desktop", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const listen = HTMLCanvasElement.prototype.addEventListener;
    HTMLCanvasElement.prototype.addEventListener = function (
      this: HTMLCanvasElement,
      ...args: Parameters<typeof listen>
    ) {
      listen.apply(this, args);
      if (
        args[0] === "webglcontextlost" &&
        this.getAttribute("aria-label") === "Game message preview"
      )
        queueMicrotask(() =>
          this.dispatchEvent(new Event("webglcontextlost", { cancelable: true })),
        );
    } as typeof listen;
  });
  await start(page);
  const form = await open(page, "Answer a sentence");
  const says = form.getByLabel("The game says…", { exact: true });
  await says.fill("Hello from your game.");
  const preview = form.getByRole("img", { name: "Game message preview" });
  await messagePixels(preview);
  const first = Buffer.from(decodePng(await preview.screenshot()).rgba);
  await says.fill("The sun shines above the clearing.");
  await messagePixels(preview);
  await colourPixels(preview);
  await expect
    .poll(async () => Buffer.from(decodePng(await preview.screenshot()).rgba).equals(first))
    .toBe(false);
  expect(errors).toEqual([]);
});

test("message preview draws a fallback when drawing throws", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const original = WebGL2RenderingContext.prototype.compileShader;
    WebGL2RenderingContext.prototype.compileShader = function (
      this: WebGL2RenderingContext,
      ...args: Parameters<typeof original>
    ) {
      const canvas = this.canvas as HTMLCanvasElement;
      if (canvas.getAttribute?.("aria-label") === "Game message preview")
        throw new Error("Preview shader compile failed");
      return original.apply(this, args);
    };
  });
  await start(page);
  const form = await open(page, "Answer a sentence");
  await form.getByLabel("The game says…", { exact: true }).fill("Hello from your game.");
  const preview = form.getByRole("img", { name: "Game message preview" });
  await messagePixels(preview);
  const first = decodePng(await preview.screenshot()).rgba;
  await form
    .getByLabel("The game says…", { exact: true })
    .fill("The sun shines above the clearing.");
  await messagePixels(preview);
  expect(decodePng(await preview.screenshot()).rgba).not.toEqual(first);
  expect(errors).toEqual([]);
});

test.describe(() => {
  // About the GPU stage, so it creates one (e2e/test.ts `gpuStage`).
  test.use({ gpuStage: true });

  for (const [width, height] of [
    [1063, 815],
    [1440, 900],
    [390, 844],
  ] as const) {
    test(`guided placement stays crisp with CRT Full saved at ${width}${width === 1440 ? " @webkit-desktop" : width === 390 ? " @phone" : ""}`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript(() => {
        localStorage.clear();
        localStorage.setItem("monotio_agi.e2e.isolated", "1");
        localStorage.setItem("monotio_agi.crtAmount", "1");
      });
      await start(page, async () =>
        page.evaluate(async () => {
          const { AgiStage } = await import("/src/three/AgiStage.ts");
          const descriptor = Object.getOwnPropertyDescriptor(AgiStage.prototype, "crtAmount")!;
          Object.defineProperty(AgiStage.prototype, "crtAmount", {
            ...descriptor,
            set(value: number) {
              descriptor.set!.call(this, value);
              (window as unknown as { placementStage: unknown }).placementStage = this;
            },
          });
        }),
      );
      const amount = () =>
        page.evaluate(
          () =>
            (window as unknown as { placementStage?: { crtAmount: number } }).placementStage
              ?.crtAmount,
        );
      await page.getByRole("radio", { name: "Play", exact: true }).click();
      await expect(page.getByTestId("gpu-canvas")).toBeVisible();
      await expect.poll(amount).toBe(1);
      await page.getByRole("radio", { name: "Create", exact: true }).click();
      await expect.poll(amount).toBe(0);
      await parts(page);
      await page.getByTestId("part-room:1:picture:1").click();
      await parts(page);
      await page.getByTestId("part-room:1:logic").click();
      let form = await open(page, "Place hero");
      await expect.poll(amount).toBe(0);
      await form.getByRole("button", { name: "Pick spot in game", exact: true }).click();
      const overlay = page.getByTestId("guided-placement");
      await expect(overlay).toBeVisible();
      await expect.poll(amount).toBe(0);
      await overlay.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(form).toBeVisible();
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await addRoom(page, "Moonlit grove");
      await parts(page);
      await page.getByTestId("part-room:1:logic").click();
      form = await open(page, "Door");
      await expect.poll(amount).toBe(0);
      // The door starts on the game; cancel the draw, then drive the form.
      await expect(overlay).toBeVisible();
      await overlay.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(form).toBeVisible();
      await form
        .getByRole("group", { name: "Destination room", exact: true })
        .getByRole("button", { name: /Moonlit grove/ })
        .click();
      for (const label of ["Drag the box on the game", "Hero arrives here"]) {
        await form.getByRole("button", { name: label, exact: true }).click();
        await expect(overlay).toBeVisible();
        await expect.poll(amount).toBe(0);
        await overlay.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(form).toBeVisible();
      }
      expect(await page.evaluate(() => localStorage.getItem("monotio_agi.crtAmount"))).toBe("1");
    });
  }
});
