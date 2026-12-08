import type { Page } from "@playwright/test";
import { expect, test } from "./test.ts";
import { isolateStorage, textHook } from "./engineProbe.ts";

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
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath(`${width}-sound-locked.png`) });

    // Muting hides the hint; unmuting brings it back while still suspended.
    await page.getByTestId("settings-menu").click();
    await page.getByTestId("toggle-mute").click();
    await expect(hint).toBeHidden();
    await page.getByTestId("toggle-mute").click();
    await expect(hint).toBeVisible();
    await page.keyboard.press("Escape");

    // Deliberate pause hides the hint and suppresses gesture unlock while paused.
    await page.getByTestId("btn-transport-pause").click();
    await expect(hint).toBeHidden();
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

    // A keydown while running unlocks audio synchronously and clears the hint.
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

    // An OS interruption shows the hint again; clicking unlocks back to running.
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
    await page.locator(".screen").click();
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
  });
}

test.describe("phone audio unlock", () => {
  test.use({ hasTouch: true });

  test("phone tap-for-sound hint stays clear of strip controls and clears on tap @phone", async ({
    page,
  }) => {
    await bootTutorialLocked(page, 390, 844);

    const hint = page.getByTestId("sound-hint");
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("Tap for sound");
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("390-sound-locked.png") });

    // Tapping unlocks suspended audio and clears the hint.
    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await page.locator(".screen").tap();
    await expect(hint).toBeHidden();

    // App switch ("interrupted") shows "Tap for sound" again; the next tap clears it.
    await page.evaluate(() => {
      const probe = (window as unknown as { __audioUnlockProbe: AudioUnlockProbe })
        .__audioUnlockProbe;
      probe.setHeld(true);
      probe.setState("interrupted");
    });
    await expect(hint).toBeVisible();
    await expect(hint).toHaveText("Tap for sound");
    await expect.poll(() => stripHintOverlaps(page)).toEqual([]);

    await page.evaluate(() =>
      (window as unknown as { __audioUnlockProbe: AudioUnlockProbe }).__audioUnlockProbe.setHeld(
        false,
      ),
    );
    await page.locator(".screen").tap();
    await expect(hint).toBeHidden();
  });
});
