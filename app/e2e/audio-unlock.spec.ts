import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { enterCreateMode, isolateStorage, textHook } from "./engineProbe.ts";

interface AudioUnlockProbe {
  setHeld(held: boolean): void;
  setState(next: "running" | "suspended" | "interrupted"): void;
  getState(): string | null;
  getResumeCount(): number;
}

async function installControlledAudioContext(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const scope = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
      __audioUnlockProbe?: AudioUnlockProbe;
    };
    const NativeAudioContext = scope.AudioContext ?? scope.webkitAudioContext;
    if (!NativeAudioContext) return;
    const stateDesc =
      Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state") ??
      Object.getOwnPropertyDescriptor(NativeAudioContext.prototype, "state");

    let held = true;
    let overrideState: "running" | "suspended" | "interrupted" | null = "suspended";
    let activeCtx: AudioContext | null = null;
    let resumeCount = 0;

    const dispatchState = (ctx: AudioContext) => {
      ctx.dispatchEvent(new Event("statechange"));
    };

    const WrappedAudioContext = function (
      this: unknown,
      options?: AudioContextOptions,
    ): AudioContext {
      const ctx = new NativeAudioContext(options);
      activeCtx = ctx;
      const realResume = ctx.resume.bind(ctx);
      Object.defineProperty(ctx, "state", {
        configurable: true,
        get() {
          if (overrideState !== null) return overrideState;
          return stateDesc?.get ? stateDesc.get.call(ctx) : "running";
        },
      });
      ctx.resume = () => {
        resumeCount++;
        if (held) return new Promise<void>(() => {});
        overrideState = "running";
        dispatchState(ctx);
        return realResume().catch(() => {});
      };
      return ctx;
    } as unknown as typeof AudioContext;
    WrappedAudioContext.prototype = NativeAudioContext.prototype;

    scope.AudioContext = WrappedAudioContext;
    if (scope.webkitAudioContext) scope.webkitAudioContext = WrappedAudioContext;
    scope.__audioUnlockProbe = {
      setHeld(nextHeld: boolean) {
        held = nextHeld;
      },
      setState(next: "running" | "suspended" | "interrupted") {
        overrideState = next;
        if (activeCtx) dispatchState(activeCtx);
      },
      getState() {
        return activeCtx ? activeCtx.state : null;
      },
      getResumeCount() {
        return resumeCount;
      },
    };
  });
}

async function stripGeometry(page: Page) {
  return {
    bar: await page.locator(".play-strip").boundingBox(),
    keys: await page.getByTestId("game-keys").boundingBox(),
    dot: await page.getByTestId("game-keys").locator(".led").boundingBox(),
    agent: await page.getByTestId("menu-agent").boundingBox(),
  };
}

/**
 * Verify that the sound hint and every play strip control stay clear of each
 * other and within the strip's horizontal bounds.
 */
async function stripHintOverlaps(page: Page): Promise<string[]> {
  return page.locator(".play-strip:visible").evaluate((strip) => {
    const stripBox = strip.getBoundingClientRect();
    const hint = strip.querySelector<HTMLElement>("[data-testid='sound-hint']");
    if (!hint) return ["missing sound-hint"];
    const hintBox = hint.getBoundingClientRect();
    const issues: string[] = [];
    if (hintBox.width <= 0 || hintBox.height <= 0) issues.push("empty sound-hint box");
    if (hintBox.left < stripBox.left - 0.5) issues.push("sound-hint past strip left");
    if (hintBox.right > stripBox.right + 0.5) issues.push("sound-hint past strip right");

    const peers = [
      ...strip.querySelectorAll<HTMLElement>(
        ".transport button, .transport [role='slider'], .keys-led, .agent-button",
      ),
    ]
      .map((element) => ({
        name: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
        box: element.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 0 && box.height > 0);

    for (const { name, box } of peers) {
      if (
        hintBox.left < box.right - 0.5 &&
        box.left < hintBox.right - 0.5 &&
        hintBox.top < box.bottom - 0.5 &&
        box.top < hintBox.bottom - 0.5
      ) {
        issues.push(`sound-hint × ${name}`);
      }
    }
    return [...new Set(issues)];
  });
}

async function bootTutorialLocked(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await installControlledAudioContext(page);
  await page.goto("/");
  await page.getByRole("button", { name: "Play the tutorial" }).click();
  await page.waitForURL(/#play\//);
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect.poll(async () => (await textHook(page)).frame).toBeGreaterThan(0);
}

for (const [width, height] of [
  [1063, 815],
  [1440, 900],
] as const) {
  test(`sound hint follows suspended, muted, paused, keydown unlock and iOS interruption at ${width}${width === 1440 ? " @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await bootTutorialLocked(page, width, height);

    const hint = page.getByTestId("sound-hint");
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("Click or press a key for sound");
    const timeline = page.getByTestId("history-timeline");
    await expect(timeline).toBeVisible();
    const lockedTimeline = await timeline.boundingBox();
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);
    const lockedGeometry = await stripGeometry(page);
    await page.screenshot({ path: test.info().outputPath(`${width}-sound-locked.png`) });

    // Opening Settings and turning Sound OFF must never call resume(), nor may
    // later clicks or keys while muted.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    const resumeBeforeMute = await page.evaluate(() =>
      (
        window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
      ).__audioUnlockProbe.getResumeCount(),
    );
    await page.getByTestId("settings-menu").click();
    await page.getByTestId("toggle-mute").click();
    await expect(hint).toBeHidden();
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
        ).__audioUnlockProbe.getResumeCount(),
      ),
    ).toBe(resumeBeforeMute);
    await page.keyboard.press("Escape");
    await page.locator(".screen").click();
    await page.keyboard.press("ArrowRight");
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
        ).__audioUnlockProbe.getResumeCount(),
      ),
    ).toBe(resumeBeforeMute);

    // Turning Sound back ON calls resume() once; hold it suspended so the hint returns.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        true,
      ),
    );
    await page.getByTestId("settings-menu").click();
    await page.getByTestId("toggle-mute").click();
    await expect(hint).toBeVisible();
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
        ).__audioUnlockProbe.getResumeCount(),
      ),
    ).toBe(resumeBeforeMute + 1);
    await page.keyboard.press("Escape");

    // Deliberate pause hides the hint and suppresses gesture unlock while paused.
    await page.getByTestId("btn-transport-pause").click();
    await expect(hint).toBeHidden();
    expect(await timeline.boundingBox(), "pausing keeps the seek target in place").toEqual(
      lockedTimeline,
    );
    const resumeBeforePausedKey = await page.evaluate(() =>
      (
        window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
      ).__audioUnlockProbe.getResumeCount(),
    );
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await page.keyboard.press("ArrowRight");
    const resumeAfterPausedKey = await page.evaluate(() =>
      (
        window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
      ).__audioUnlockProbe.getResumeCount(),
    );
    expect(resumeAfterPausedKey).toBe(resumeBeforePausedKey);

    // Keep suspended when unpausing so the hint reappears before a gesture unlocks it.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        true,
      ),
    );
    await page.getByTestId("btn-transport-resume").click();
    await expect(hint).toBeVisible();

    // A keydown while running unlocks audio synchronously and clears the hint
    // without moving the Keys indicator or Agent button.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await page.keyboard.press("ArrowRight");
    await expect(hint).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
          ).__audioUnlockProbe.getState(),
        ),
      )
      .toBe("running");
    expect(await stripGeometry(page)).toEqual(lockedGeometry);
    expect(await timeline.boundingBox(), "unlocking sound keeps the seek target in place").toEqual(
      lockedTimeline,
    );

    // An OS interruption shows the hint again; clicking the hint itself exercises
    // the window capture listener directly and unlocks back to running.
    await page.evaluate(() => {
      const probe = (window as unknown as { __audioUnlockProbe: AudioUnlockProbe })
        .__audioUnlockProbe;
      probe.setHeld(true);
      probe.setState("interrupted");
    });
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("Click or press a key for sound");

    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await hint.click();
    await expect(hint).toBeHidden();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
          ).__audioUnlockProbe.getState(),
        ),
      )
      .toBe("running");
    expect(await stripGeometry(page)).toEqual(lockedGeometry);
  });
}

test("typing in a Create editor never restarts interrupted gameplay audio; clicking the Create stage does", async ({
  page,
}) => {
  await bootTutorialLocked(page, 1440, 900);
  await page.evaluate(() =>
    (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
      false,
    ),
  );
  await page.getByTestId("sound-hint").click();
  await expect(page.getByTestId("sound-hint")).toBeHidden();

  await enterCreateMode(page);
  await page.getByTestId("part-words").click();
  const editorInput = page.getByTestId("workspace-words-editor").locator("input").first();
  await expect(editorInput).toBeVisible();

  await page.evaluate(() => {
    const probe = (window as unknown as { __audioUnlockProbe: AudioUnlockProbe })
      .__audioUnlockProbe;
    probe.setHeld(false);
    probe.setState("interrupted");
  });
  const resumeBeforeEdit = await page.evaluate(() =>
    (
      window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
    ).__audioUnlockProbe.getResumeCount(),
  );

  await editorInput.click();
  await page.keyboard.type("lamp");
  expect(
    await page.evaluate(() =>
      (
        window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
      ).__audioUnlockProbe.getResumeCount(),
    ),
  ).toBe(resumeBeforeEdit);
  expect(
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.getState(),
    ),
  ).toBe("interrupted");

  // Interacting intentionally with the Create playtest surface still unlocks audio.
  await page.locator(".screen").click();
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __audioUnlockProbe: AudioUnlockProbe }
        ).__audioUnlockProbe.getState(),
      ),
    )
    .toBe("running");
});

test.describe("phone audio unlock", () => {
  test.use({ hasTouch: true });

  test("phone tap-for-sound hint keeps controls still, clears via window capture, and stays clear of strip controls @phone", async ({
    page,
  }) => {
    // Let the game start before the timeline arrives, as on a cold phone load.
    const release = Promise.withResolvers<void>();
    await page.route("**/TransportBar.vue*", async (route) => {
      await release.promise;
      await route.continue();
    });
    const hint = page.getByTestId("sound-hint");
    const timeline = page.getByTestId("history-transport");
    let lockedGeometry;
    try {
      await bootTutorialLocked(page, 390, 844);
      await expect(hint).toBeVisible();
      await expect(hint).toHaveText("Tap for sound");
      await expect(timeline).toHaveCount(0);
      lockedGeometry = await stripGeometry(page);
    } finally {
      release.resolve();
    }
    await expect(timeline).toBeVisible();
    expect(await stripGeometry(page)).toEqual(lockedGeometry);
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("390-sound-locked.png") });

    // Tapping the hint itself (no handler on the span) proves the window capture
    // listener unlocks suspended audio and leaves Keys/Agent geometry unchanged.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await hint.tap();
    await expect(hint).toBeHidden();
    expect(await stripGeometry(page)).toEqual(lockedGeometry);

    // App switch ("interrupted") shows "Tap for sound" again without shifting controls.
    await page.evaluate(() => {
      const probe = (window as unknown as { __audioUnlockProbe: AudioUnlockProbe })
        .__audioUnlockProbe;
      probe.setHeld(true);
      probe.setState("interrupted");
    });
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("Tap for sound");
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);
    expect(await stripGeometry(page)).toEqual(lockedGeometry);

    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await hint.tap();
    await expect(hint).toBeHidden();
    expect(await stripGeometry(page)).toEqual(lockedGeometry);
  });
});
