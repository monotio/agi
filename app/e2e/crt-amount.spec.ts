import { test, expect } from "./test.ts";
import type { Page } from "@playwright/test";
import { waitForRoom } from "./engineProbe.ts";
import { decodePng } from "../../scripts/png.ts";

// About the GPU stage, so every test creates one (e2e/test.ts `gpuStage`).
test.use({ gpuStage: true });

async function play(page: Page, full = false): Promise<void> {
  if (full) {
    await page.addInitScript(() => {
      if (
        localStorage.getItem("monotio_agi.crtAmount") === null &&
        localStorage.getItem("monotio_agi.crt") === null
      )
        localStorage.setItem("monotio_agi.crtAmount", "1");
    });
  }
  await page.goto("/");
  // Observe the actual uniform through the public stage property; keep this
  // probe in the test rather than adding a browser-only production API.
  await page.evaluate(async () => {
    const { AgiStage } = await import("/src/three/AgiStage.ts");
    const descriptor = Object.getOwnPropertyDescriptor(AgiStage.prototype, "crtAmount")!;
    Object.defineProperty(AgiStage.prototype, "crtAmount", {
      ...descriptor,
      set(value: number) {
        descriptor.set!.call(this, value);
        (window as unknown as { crtStage: unknown }).crtStage = this;
      },
    });
  });
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await expect(page.getByTestId("gpu-canvas")).toBeVisible();
}

async function uniformAmount(page: Page): Promise<number> {
  return page.evaluate(
    () => (window as unknown as { crtStage: { crtAmount: number } }).crtStage.crtAmount,
  );
}

async function reloadGame(page: Page): Promise<void> {
  await page.reload();
  const game = page.getByTestId("gpu-canvas");
  const play = page.getByTestId("catalog-play-adventure-department");
  await expect(game.or(play).filter({ visible: true })).toBeVisible();
  if (await play.isVisible()) await play.click();
  await expect(game).toBeVisible();
}

async function settings(page: Page) {
  await page.getByTestId("settings-menu").click();
  const slider = page.getByRole("slider", { name: "CRT", exact: true });
  await expect(slider).toBeVisible();
  return slider;
}

test("CRT steps preview their uniform live, support keys and persist after reload @phone", async ({
  page,
}) => {
  await play(page, true);
  const slider = await settings(page);
  await expect(slider).toHaveValue("1");
  await slider.focus();
  await slider.press("Home");
  const labels = ["Off", "25%", "50%", "75%", "Full"];
  for (let step = 0; step <= 4; step++) {
    if (step) await slider.press("ArrowRight");
    await expect(slider).toHaveValue(String(step / 4));
    await expect(slider).toHaveAttribute("aria-valuetext", labels[step]!);
    const label = page.getByTestId("crt-value");
    await expect(label).toBeVisible();
    await expect(label).toHaveText(labels[step]!);
    await expect.poll(() => uniformAmount(page)).toBe(step / 4);
  }
  await slider.press("ArrowLeft");
  await slider.press("ArrowDown");
  await expect(slider).toHaveValue("0.5");
  await expect.poll(() => uniformAmount(page)).toBe(0.5);
  expect(await page.evaluate(() => localStorage.getItem("monotio_agi.crtAmount"))).toBe("0.5");
  await reloadGame(page);
  const restored = await settings(page);
  await expect(restored).toHaveValue("0.5");
  await restored.press("End");
  await expect(restored).toHaveValue("1");
});

test("CRT Off renders exactly the flat material's pixels and reuses the shader @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.evaluate(async () => {
    const { AgiStage } = await import("/src/three/AgiStage.ts");
    const canvas = document.createElement("canvas");
    canvas.dataset["testid"] = "crt-flat";
    canvas.style.cssText = "position:fixed;inset:0;width:1280px;height:800px;z-index:9999";
    document.body.append(canvas);
    const stage = await AgiStage.create(canvas);
    if (!stage) throw new Error("GPU stage unavailable");
    const frame = new Uint8Array(320 * 200 * 4);
    for (let y = 0; y < 200; y++)
      for (let x = 0; x < 320; x++)
        frame.set([(x % 16) * 17, (y % 16) * 17, ((x + y) % 16) * 17, 255], (y * 320 + x) * 4);
    // Directly select the existing flat material as the independent reference.
    const internals = stage as unknown as { quad: { material: unknown }; flatMaterial: unknown };
    internals.quad.material = internals.flatMaterial;
    stage.render(frame, true);
    (window as unknown as { crtStage: unknown }).crtStage = stage;
  });
  const canvas = page.getByTestId("crt-flat");
  await expect(canvas).toBeVisible();
  // WebKit's compositor may still show the page under a newly mounted
  // WebGL canvas. Establish a hand-computed source pixel before comparing.
  const readyPixel = async () => {
    await page.evaluate(() =>
      (window as unknown as { crtStage: { flush(): void } }).crtStage.flush(),
    );
    const image = decodePng(await canvas.screenshot());
    const at = (162 * image.width + 162) * 4;
    return [...image.rgba.subarray(at, at + 3)];
  };
  await expect.poll(readyPixel).toEqual([136, 136, 0]);
  const flat = decodePng(
    await canvas.screenshot({ path: test.info().outputPath("flat-reference.png") }),
  );
  const versions = await page.evaluate(() => {
    const stage = (
      window as unknown as {
        crtStage: {
          crtAmount: number;
          crtMaterial: { version: number };
          quad: { material: unknown };
          flatMaterial: unknown;
        };
      }
    ).crtStage;
    const version = stage.crtMaterial.version;
    if (stage.crtAmount !== 1) throw new Error("Initial CRT uniform must be Full");
    for (const amount of [0.25, 0.5, 0.75, 1, 0]) {
      stage.crtAmount = amount;
      if (stage.crtAmount !== amount) throw new Error("CRT amount must update its uniform");
      if (amount > 0 && stage.quad.material === stage.flatMaterial)
        throw new Error("Positive amounts must use the CRT material");
    }
    return {
      before: version,
      after: stage.crtMaterial.version,
      flat: stage.quad.material === stage.flatMaterial,
    };
  });
  expect(versions).toEqual({ before: versions.before, after: versions.before, flat: true });
  await expect.poll(readyPixel).toEqual([136, 136, 0]);
  const off = decodePng(await canvas.screenshot({ path: test.info().outputPath("crt-off.png") }));
  expect(Buffer.from(off.rgba).equals(Buffer.from(flat.rgba))).toBe(true);
});

test("CRT Off shows the game's exact pixels whatever has the keyboard @webkit-desktop", async ({
  page,
}) => {
  // Off means the plain frame: no keyboard light on the glass edge and no
  // standby dimming drawn into the picture (the page outlines it instead).
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const source = await page.evaluate(async () => {
    const { AgiStage } = await import("/src/three/AgiStage.ts");
    const canvas = document.createElement("canvas");
    canvas.dataset["testid"] = "crt-exact";
    canvas.style.cssText = "position:fixed;inset:0;width:1280px;height:800px;z-index:9999";
    document.body.append(canvas);
    const stage = await AgiStage.create(canvas);
    if (!stage) throw new Error("GPU stage unavailable");
    const frame = new Uint8Array(320 * 200 * 4);
    for (let y = 0; y < 200; y++)
      for (let x = 0; x < 320; x++)
        frame.set([(x % 16) * 17, (y % 16) * 17, ((x + y) % 16) * 17, 255], (y * 320 + x) * 4);
    stage.crtAmount = 0;
    stage.render(frame, true);
    (window as unknown as { crtStage: unknown }).crtStage = stage;
    return [...frame];
  });
  const canvas = page.getByTestId("crt-exact");
  await expect(canvas).toBeVisible();
  const mismatches = async (focused: boolean, standby: boolean) => {
    await page.evaluate(
      ([f, s]) => {
        const stage = (
          window as unknown as {
            crtStage: { setAttention(f: boolean, s: boolean): void; flush(): void };
          }
        ).crtStage;
        stage.setAttention(f!, s!);
        stage.flush();
      },
      [focused, standby],
    );
    const image = decodePng(await canvas.screenshot());
    const scale = image.width / 320;
    let wrong = 0;
    for (let y = 0; y < image.height; y++)
      for (let x = 0; x < image.width; x++) {
        const at = (y * image.width + x) * 4;
        const from = (Math.floor(y / scale) * 320 + Math.floor(x / scale)) * 4;
        for (let c = 0; c < 3; c++) if (image.rgba[at + c] !== source[from + c]) wrong++;
      }
    return wrong;
  };
  // WebKit's compositor may still show the page under a new WebGL canvas.
  await expect.poll(() => mismatches(false, false)).toBe(0);
  expect(await mismatches(true, false), "the game has the keyboard").toBe(0);
  expect(await mismatches(false, true), "the keyboard is elsewhere").toBe(0);
});

test("CRT Off snaps attention synchronously without scheduling a fade loop @webkit-desktop", async ({
  page,
}) => {
  // Needs motion so CRT On takes the rAF fade path while CRT Off skips it.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  const result = await page.evaluate(async () => {
    const { AgiStage } = await import("/src/three/AgiStage.ts");
    const canvas = document.createElement("canvas");
    canvas.dataset["testid"] = "crt-attention";
    canvas.style.cssText = "position:fixed;inset:0;width:640px;height:400px;z-index:9999";
    document.body.append(canvas);
    const stage = await AgiStage.create(canvas);
    if (!stage) throw new Error("GPU stage unavailable");
    const frame = new Uint8Array(320 * 200 * 4).fill(180);
    stage.crtAmount = 0;
    stage.render(frame, true);
    (window as unknown as { crtStage: unknown }).crtStage = stage;

    const internals = stage as unknown as {
      focusLevel: { value: number };
      wakeLevel: { value: number };
      attentionRaf: number | null;
      renderPass(): void;
    };
    const origRaf = window.requestAnimationFrame.bind(window);
    const origRenderPass = internals.renderPass.bind(stage);
    let rafCount = 0;
    let renderCount = 0;
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCount++;
      return origRaf(cb);
    }) as typeof window.requestAnimationFrame;
    internals.renderPass = () => {
      renderCount++;
      origRenderPass();
    };

    try {
      stage.setAttention(true, false);
      const focusedOff = {
        rafCount,
        renderCount,
        focus: internals.focusLevel.value,
        wake: internals.wakeLevel.value,
        pendingRaf: internals.attentionRaf !== null,
      };

      stage.setAttention(false, true);
      const standbyOff = {
        rafCount,
        renderCount,
        focus: internals.focusLevel.value,
        wake: internals.wakeLevel.value,
        pendingRaf: internals.attentionRaf !== null,
      };

      // Turning CRT back on must immediately reflect the snapped standby state.
      stage.crtAmount = 1;
      const turnedOn = {
        focus: internals.focusLevel.value,
        wake: internals.wakeLevel.value,
      };

      // Turning CRT back off mid-fade cancels the loop and snaps to the target.
      stage.setAttention(true, false);
      const startedOnFade = {
        rafCount,
        pendingRaf: internals.attentionRaf !== null,
      };
      stage.crtAmount = 0;
      const rendersAfterCancel = renderCount;
      // Wait across animation frames past the 160ms fade window so an uncancelled
      // rAF loop would fire, render extra frames, and overwrite the snapped uniforms.
      let minFocus = internals.focusLevel.value;
      let minWake = internals.wakeLevel.value;
      const waitStart = performance.now();
      let frames = 0;
      while (frames < 4 || performance.now() - waitStart < 200) {
        await new Promise<void>((resolve) => origRaf(() => resolve()));
        frames++;
        minFocus = Math.min(minFocus, internals.focusLevel.value);
        minWake = Math.min(minWake, internals.wakeLevel.value);
      }
      const cancelledMidFade = {
        extraRenders: renderCount - rendersAfterCancel,
        minFocus,
        minWake,
        focus: internals.focusLevel.value,
        wake: internals.wakeLevel.value,
        pendingRaf: internals.attentionRaf !== null,
      };
      stage.crtAmount = 1;
      const turnedOnAfterCancel = {
        focus: internals.focusLevel.value,
        wake: internals.wakeLevel.value,
      };

      return {
        focusedOff,
        standbyOff,
        turnedOn,
        startedOnFade,
        cancelledMidFade,
        turnedOnAfterCancel,
      };
    } finally {
      window.requestAnimationFrame = origRaf;
      internals.renderPass = origRenderPass;
    }
  });

  expect(result.focusedOff).toEqual({
    rafCount: 0,
    renderCount: 0,
    focus: 1,
    wake: 1,
    pendingRaf: false,
  });
  expect(result.standbyOff).toEqual({
    rafCount: 0,
    renderCount: 0,
    focus: 0,
    wake: 0.72,
    pendingRaf: false,
  });
  expect(result.turnedOn).toEqual({ focus: 0, wake: 0.72 });
  expect(result.startedOnFade.rafCount).toBeGreaterThan(0);
  expect(result.startedOnFade.pendingRaf).toBe(true);
  expect(result.cancelledMidFade).toEqual({
    extraRenders: 0,
    minFocus: 1,
    minWake: 1,
    focus: 1,
    wake: 1,
    pendingRaf: false,
  });
  expect(result.turnedOnAfterCancel).toEqual({ focus: 1, wake: 1 });

  // Visible pixel check: switching CRT back on after standby while Off renders dimmer than awake.
  const canvas = page.getByTestId("crt-attention");
  await expect(canvas).toBeVisible();
  const centerLuma = async () => {
    await page.evaluate(() =>
      (window as unknown as { crtStage: { flush(): void } }).crtStage.flush(),
    );
    const image = decodePng(await canvas.screenshot());
    let total = 0;
    let count = 0;
    for (let y = Math.floor(image.height * 0.45); y < Math.floor(image.height * 0.55); y++)
      for (let x = Math.floor(image.width * 0.45); x < Math.floor(image.width * 0.55); x++) {
        const at = (y * image.width + x) * 4;
        total += image.rgba[at]! + image.rgba[at + 1]! + image.rgba[at + 2]!;
        count += 3;
      }
    return total / count;
  };
  await expect.poll(centerLuma).toBeGreaterThan(150);
  const awakeLuma = await centerLuma();
  await page.evaluate(() => {
    const stage = (
      window as unknown as {
        crtStage: { crtAmount: number; setAttention(f: boolean, s: boolean): void };
      }
    ).crtStage;
    stage.crtAmount = 0;
    stage.setAttention(false, true);
    stage.crtAmount = 1;
  });
  await expect.poll(centerLuma).toBeLessThan(awakeLuma - 15);
});

test("CRT Off outlines the focused game screen within the viewport and clears it on blur or CRT On @webkit-desktop", async ({
  page,
  browserName,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("monotio_agi.crtAmount", "0");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await play(page);
  await expect.poll(() => uniformAmount(page)).toBe(0);

  const stage = page.locator(".stage");
  const screen = page.locator(".screen");
  const outline = () =>
    screen.evaluate((el) => {
      const style = getComputedStyle(el);
      return { style: style.outlineStyle, width: style.outlineWidth };
    });

  // Focused game with CRT Off draws the flat-keys outline outside the screen.
  // At 1440x900 the screen is height-constrained so all 4 outline sides stay inside
  // the viewport; at 1063x815 (Chromium) it fills width by design with top/bottom clearance in .stage.
  await screen.click();
  await expect(screen).toHaveClass(/\bflat-keys\b/);
  await expect.poll(outline).toEqual({ style: "solid", width: "2px" });
  const sizes =
    browserName === "webkit"
      ? [{ width: 1440, height: 900 }]
      : [
          { width: 1440, height: 900 },
          { width: 1063, height: 815 },
        ];
  for (const size of sizes) {
    await page.setViewportSize(size);
    await expect
      .poll(async () => {
        const box = await screen.boundingBox();
        const stageBox = await stage.boundingBox();
        if (!box || !stageBox) return false;
        if (size.width === 1440) {
          return (
            box.x >= 5 &&
            box.x + box.width <= size.width - 5 &&
            box.y >= 5 &&
            box.y + box.height <= size.height - 5
          );
        }
        return box.y >= stageBox.y + 5 && box.y + box.height <= stageBox.y + stageBox.height - 5;
      })
      .toBe(true);
    await page.screenshot({
      path: test.info().outputPath(`crt-off-desktop-${size.width}.png`),
      animations: "disabled",
    });
  }
  if (sizes.length > 1) await page.setViewportSize({ width: 1440, height: 900 });

  // Opening Settings moves keyboard focus off the game and clears the outline.
  const slider = await settings(page);
  await slider.focus();
  await expect(screen).not.toHaveClass(/\bflat-keys\b/);
  await expect.poll(async () => (await outline()).style).toBe("none");

  // Turning CRT back on removes flat-keys even once the game regains focus.
  await slider.fill("1");
  await expect.poll(() => uniformAmount(page)).toBe(1);
  await slider.press("Escape");
  await expect(slider).toBeHidden();
  await screen.click();
  await expect(page.getByTestId("game-keys")).toHaveClass(/\bon\b/);
  await expect(screen).toHaveClass(/\btube\b/);
  await expect(screen).not.toHaveClass(/\bflat-keys\b/);
  await expect.poll(async () => (await outline()).style).toBe("none");

  // Losing the GPU falls back to the 2D canvas and keeps the flat-keys focus outline
  // even when focus is on the document body rather than the hidden command input.
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    (window as unknown as { crtStage: { onLost: (() => void) | null } }).crtStage.onLost?.();
  });
  await expect(page.getByTestId("game-canvas")).toBeVisible();
  await expect(page.getByTestId("game-keys")).toHaveClass(/\bon\b/);
  await expect(screen).toHaveClass(/\bflat-keys\b/);
  await expect.poll(outline).toEqual({ style: "solid", width: "2px" });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("CRT Off outlines the game screen on phone and stays clear of touch controls @phone", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("monotio_agi.crtAmount", "0");
      localStorage.setItem("monotio_agi.touchControls", "on");
    });
    await play(page);
    await expect.poll(() => uniformAmount(page)).toBe(0);

    const screen = page.locator(".screen");
    const touchControls = page.getByTestId("touch-controls");
    const outline = () =>
      screen.evaluate((el) => {
        const style = getComputedStyle(el);
        return { style: style.outlineStyle, width: style.outlineWidth };
      });

    // Phone Play starts with game focus and keeps the 5px outline clear of edges and touch controls.
    await expect(screen).toHaveClass(/\bflat-keys\b/);
    await expect.poll(outline).toEqual({ style: "solid", width: "2px" });
    await expect(touchControls).toBeVisible();

    // Tapping the game screen on touch keeps focus on the game and does not clip the outline.
    await screen.tap();
    await expect(screen).toHaveClass(/\bflat-keys\b/);
    await expect.poll(outline).toEqual({ style: "solid", width: "2px" });
    const screenBox = (await screen.boundingBox())!;
    const touchBox = (await touchControls.boundingBox())!;
    expect(screenBox.x).toBeGreaterThanOrEqual(5);
    expect(screenBox.x + screenBox.width).toBeLessThanOrEqual(390 - 5);
    expect(screenBox.y + screenBox.height + 5).toBeLessThanOrEqual(touchBox.y);
    await page.screenshot({
      path: test.info().outputPath("crt-off-phone-390.png"),
      animations: "disabled",
    });

    // Tapping Settings opens the sheet and clears flat-keys while Settings holds focus.
    await page.getByTestId("settings-menu").tap();
    const slider = page.getByRole("slider", { name: "CRT", exact: true });
    await expect(slider).toBeVisible();
    await expect(screen).not.toHaveClass(/\bflat-keys\b/);
    await expect.poll(async () => (await outline()).style).toBe("none");

    // Turning CRT on and closing Settings restores game focus without flat-keys.
    await slider.fill("1");
    await expect.poll(() => uniformAmount(page)).toBe(1);
    await page.getByTestId("settings-menu-menu").getByRole("button", { name: "Close" }).tap();
    await expect(slider).toBeHidden();
    await expect(page.getByTestId("game-keys")).toHaveClass(/\bon\b/);
    await expect(screen).toHaveClass(/\btube\b/);
    await expect(screen).not.toHaveClass(/\bflat-keys\b/);
    await expect.poll(async () => (await outline()).style).toBe("none");
  });
});

test("CRT screenshots show every step and Settings fits each screen @phone", async ({
  page,
  browserName,
}) => {
  const sizes =
    browserName === "webkit"
      ? [{ width: 390, height: 844 }]
      : [
          { width: 1063, height: 815 },
          { width: 1440, height: 900 },
        ];
  await play(page, true);
  for (const size of sizes) {
    await page.setViewportSize(size);
    const slider = await settings(page);
    for (const amount of [0, 0.25, 0.5, 0.75, 1]) {
      await slider.fill(String(amount));
      await expect.poll(() => uniformAmount(page)).toBe(amount);
      await page.screenshot({
        path: test.info().outputPath(`after-${size.width}-${amount}.png`),
        animations: "disabled",
      });
    }
    const box = (await slider.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(size.width);
    await slider.press("Escape");
    await expect(slider).toBeHidden();
  }
});
