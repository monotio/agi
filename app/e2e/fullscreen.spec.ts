import type { Page } from "@playwright/test";
import { expect, reviewShot, test } from "./test.ts";
import { isolateStorage, surfaceBox, textHook, waitForCycles, waitForRoom } from "./engineProbe.ts";

async function bootTutorial(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.route("**/fixtures/", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1, { coldBoot: true });
  await waitForCycles(page, 2);
}

async function installLockedAudioAndFullscreen(page: Page): Promise<void> {
  await page.addInitScript(() => {
    Object.defineProperty(document, "fullscreenEnabled", {
      configurable: true,
      get: () => true,
    });
    const scope = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const NativeAudioContext = scope.AudioContext ?? scope.webkitAudioContext;
    if (!NativeAudioContext) return;
    const WrappedAudioContext = function (
      this: unknown,
      options?: AudioContextOptions,
    ): AudioContext {
      const ctx = new NativeAudioContext(options);
      Object.defineProperty(ctx, "state", {
        configurable: true,
        get: () => "suspended",
      });
      ctx.resume = () => new Promise<void>(() => {});
      return ctx;
    } as unknown as typeof AudioContext;
    WrappedAudioContext.prototype = NativeAudioContext.prototype;
    scope.AudioContext = WrappedAudioContext;
    if (scope.webkitAudioContext) scope.webkitAudioContext = WrappedAudioContext;
  });
}

async function playStripLayoutIssues(page: Page): Promise<string[]> {
  return page.locator(".play-strip:visible").evaluate((strip) => {
    const stripBox = strip.getBoundingClientRect();
    const issues: string[] = [];
    if (document.scrollingElement && document.scrollingElement.scrollWidth > window.innerWidth + 1)
      issues.push(
        `page horizontal overflow (${document.scrollingElement.scrollWidth} > ${window.innerWidth})`,
      );

    const items = [
      ...strip.querySelectorAll<HTMLElement>(
        ".transport button, .transport [role='slider'], [data-testid='sound-hint'], [data-testid='fullscreen'], [data-testid='game-keys'], [data-testid='menu-agent']",
      ),
    ]
      .map((element) => ({
        el: element,
        name:
          element.getAttribute("data-testid") ??
          element.getAttribute("aria-label") ??
          element.textContent?.trim() ??
          element.tagName,
        box: element.getBoundingClientRect(),
      }))
      .filter(({ box }) => box.width > 0 && box.height > 0);

    for (const { name, box } of items) {
      if (box.left < stripBox.left - 0.5) issues.push(`${name} past strip left`);
      if (box.right > stripBox.right + 0.5) issues.push(`${name} past strip right`);
    }

    for (const [index, a] of items.entries()) {
      for (const b of items.slice(index + 1)) {
        if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
        // The marks of the timeline lie on it, as a group of their own beside the slider.
        if (a.el.matches("[role='slider']") && b.el.closest(".transport-marks")) continue;
        if (
          a.box.left < b.box.right - 0.5 &&
          b.box.left < a.box.right - 0.5 &&
          a.box.top < b.box.bottom - 0.5 &&
          b.box.top < a.box.bottom - 0.5
        ) {
          issues.push(`${a.name} × ${b.name}`);
        }
      }
    }
    return [...new Set(issues)];
  });
}

test("Full screen enters on the shell root, hides the top bar, scales the stage, keeps print windows, and restores layout @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootTutorial(page);

  const playBar = page.locator(".play-bar");
  const button = page.getByTestId("fullscreen");
  await expect(playBar).toBeVisible();
  await expect(button).toBeVisible();
  await expect(button).toHaveText("Full screen");

  const normalSurface = await surfaceBox(page);
  await reviewShot(page, "1440-normal");

  // Open an in-canvas AGI print window before entering fullscreen.
  await page.locator("#game-command").focus();
  await page.keyboard.press("F1");
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();

  await button.click();
  await expect(button).toHaveText("Exit full screen");
  await expect(playBar).toBeHidden();
  expect(
    await page.evaluate(() => {
      const fs =
        document.fullscreenElement ??
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement ??
        null;
      return fs?.classList.contains("app-container") ?? false;
    }),
  ).toBe(true);
  await expect(page.locator(".app-container")).toHaveClass(/\bis-fullscreen\b/);
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();

  // With the top bar hidden, the stage scales the aspect-correct surface larger.
  await expect
    .poll(async () => (await surfaceBox(page)).width)
    .toBeGreaterThan(normalSurface.width);
  const fullscreenSurface = await surfaceBox(page);
  expect(fullscreenSurface.height).toBeGreaterThan(normalSurface.height);
  await reviewShot(page, "1440-fullscreen");

  // Dismiss the print window while still in fullscreen.
  await page.locator("#game-command").focus();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await textHook(page)).modal).toBeNull();

  // Clicking Exit full screen restores normal layout and exact stage fit.
  await button.click();
  await expect(button).toHaveText("Full screen");
  await expect(playBar).toBeVisible();
  await expect(page.locator(".app-container")).not.toHaveClass(/\bis-fullscreen\b/);
  await expect.poll(() => surfaceBox(page)).toMatchObject(normalSurface);

  // External browser exit (e.g. browser Esc) also reconciles label and chrome.
  await button.click();
  await expect(button).toHaveText("Exit full screen");
  await expect(playBar).toBeHidden();
  await page.evaluate(async () => {
    const doc = document as Document & { webkitExitFullscreen?: () => void };
    if (doc.exitFullscreen) await doc.exitFullscreen();
    else doc.webkitExitFullscreen?.();
  });
  await expect(button).toHaveText("Full screen");
  await expect(playBar).toBeVisible();
  await expect.poll(() => surfaceBox(page)).toMatchObject(normalSurface);
});

test("Agent drawer and shell dialogs stay visible and focusable inside full screen without leaking pause @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootTutorial(page);

  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Exit full screen");

  await page.getByTestId("menu-agent").click();
  const drawer = page.getByTestId("workspace-agent-panel");
  await expect(drawer).toBeVisible();
  expect(
    await page.evaluate(() => {
      const fs =
        document.fullscreenElement ??
        (document as Document & { webkitFullscreenElement?: Element | null })
          .webkitFullscreenElement ??
        null;
      const el = document.querySelector("[data-testid='workspace-agent-panel']");
      return Boolean(fs && el && fs.contains(el));
    }),
  ).toBe(true);

  const composer = drawer.getByTestId("agent-message");
  await composer.focus();
  await expect(composer).toBeFocused();
  await reviewShot(page, "1440-fullscreen-agent");

  // Native dialogs opened from inside fullscreen stay inside the fullscreen root.
  const aiButton = drawer.getByTestId("agent-open-ai-settings");
  if (await aiButton.isVisible()) {
    await aiButton.click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog).toBeVisible();
    expect(
      await page.evaluate(() => {
        const fs =
          document.fullscreenElement ??
          (document as Document & { webkitFullscreenElement?: Element | null })
            .webkitFullscreenElement ??
          null;
        const openDialog = document.querySelector("dialog[open]");
        return Boolean(fs && openDialog && fs.contains(openDialog));
      }),
    ).toBe(true);
    await dialog
      .getByRole("button", { name: /Cancel/ })
      .first()
      .click();
    await expect(dialog).toBeHidden();
  }

  // Closing the Agent drawer keeps fullscreen active and releases only its own pause.
  await drawer.getByTestId("agent-panel-close").click();
  await expect(drawer).toBeHidden();
  await expect(page.getByTestId("fullscreen")).toHaveText("Exit full screen");
  await expect(page.locator("#game-command")).toBeFocused();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.paused ?? true)).toBe(false);

  const beforeX = (await textHook(page)).egoX;
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(beforeX);

  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Full screen");
});

test("leaving the game to Home exits full screen automatically, including pending requests @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootTutorial(page);

  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Exit full screen");

  // Quit the AGI game via Alt+Z -> Enter while fullscreen is active.
  await page.locator("#game-command").focus();
  await page.keyboard.press("Alt+KeyZ");
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("catalog-play-adventure-department")).toBeVisible();
  await expect(page.locator("header.header")).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.fullscreenElement ??
          (document as Document & { webkitFullscreenElement?: Element | null })
            .webkitFullscreenElement ??
          null,
      ),
    )
    .toBeNull();
  await expect(page.locator(".app-container")).not.toHaveClass(/\bis-fullscreen\b/);

  // Now hold requestFullscreen() in flight while quitting to Home, then settle it.
  await page.getByTestId("catalog-play-adventure-department").click();
  await waitForRoom(page, 1);
  await page.evaluate(() => {
    const scope = window as unknown as { __releasePendingFullscreen?: () => void };
    let fakeFullscreenEl: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fakeFullscreenEl,
    });
    document.exitFullscreen = async () => {
      fakeFullscreenEl = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    };
    function holdFullscreen(target: Element): Promise<void> {
      return new Promise<void>((resolve) => {
        scope.__releasePendingFullscreen = () => {
          fakeFullscreenEl = target;
          document.dispatchEvent(new Event("fullscreenchange"));
          resolve();
        };
      });
    }
    Element.prototype.requestFullscreen = function (this: Element) {
      return holdFullscreen(this);
    };
  });

  await page.getByTestId("fullscreen").click();
  await page.locator("#game-command").focus();
  await page.keyboard.press("Alt+KeyZ");
  await expect.poll(async () => (await textHook(page)).modal).not.toBeNull();
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("catalog-play-adventure-department")).toBeVisible();

  await page.evaluate(() => {
    (
      window as unknown as { __releasePendingFullscreen?: () => void }
    ).__releasePendingFullscreen?.();
  });
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBeNull();
  await expect(page.locator(".app-container")).not.toHaveClass(/\bis-fullscreen\b/);
});

test("unsupported browsers omit the Full screen button, and refused requests produce zero errors @phone", async ({
  browser,
  page,
}) => {
  // iPhone Safari: fullscreenEnabled and webkitFullscreenEnabled are absent/false.
  const unsupportedContext = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
  });
  const unsupportedPage = await unsupportedContext.newPage();
  await unsupportedPage.addInitScript(() => {
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => false });
    Object.defineProperty(document, "webkitFullscreenEnabled", {
      configurable: true,
      get: () => false,
    });
  });
  await bootTutorial(unsupportedPage);
  await expect(unsupportedPage.getByTestId("game-keys")).toBeVisible();
  await expect(unsupportedPage.getByTestId("fullscreen")).toHaveCount(0);
  await unsupportedContext.close();

  // Refused requestFullscreen() produces zero pageerror / unhandledrejection events.
  const errors: string[] = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.addInitScript(() => {
    const rejections: string[] = [];
    (window as unknown as { __unhandledRejections: string[] }).__unhandledRejections = rejections;
    window.addEventListener("unhandledrejection", (event) => {
      rejections.push(String(event.reason));
    });
    Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true });
    const reject = () => Promise.reject(new DOMException("Fullscreen denied", "NotAllowedError"));
    Element.prototype.requestFullscreen = reject;
    (
      Element.prototype as Element & { webkitRequestFullscreen?: () => Promise<void> }
    ).webkitRequestFullscreen = reject;
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await bootTutorial(page);
  const button = page.getByTestId("fullscreen");
  await expect(button).toBeVisible();
  await button.click();
  await expect(button).toHaveText("Full screen");
  await expect(page.locator(".play-bar")).toBeVisible();
  expect(errors).toEqual([]);
  expect(
    await page.evaluate(
      () => (window as unknown as { __unhandledRejections: string[] }).__unhandledRejections,
    ),
  ).toEqual([]);
});

test("desktop 1063 and 1440 strips keep zero overlap or overflow with sound-hint and Full screen @webkit-desktop", async ({
  page,
}) => {
  await installLockedAudioAndFullscreen(page);
  await page.setViewportSize({ width: 1063, height: 815 });
  await bootTutorial(page);
  await expect(page.getByTestId("sound-hint")).toBeVisible();
  await expect(page.getByTestId("fullscreen")).toBeVisible();
  expect(await playStripLayoutIssues(page)).toEqual([]);
  await reviewShot(page, "1063-desktop-strip-fullscreen-sound");

  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Exit full screen");
  expect(await playStripLayoutIssues(page)).toEqual([]);
  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Full screen");

  await page.setViewportSize({ width: 1440, height: 900 });
  expect(await playStripLayoutIssues(page)).toEqual([]);
});

test("post-exit resize at unchanged width keeps the play strip in view @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 850 });
  await bootTutorial(page);

  // Reproduce fullscreenchange firing at 1440×1000 followed by browser chrome returning at 1440×850.
  await page.evaluate(() => {
    let fakeFs: Element | null = null;
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => fakeFs,
    });
    function grantFakeFullscreen(target: Element): void {
      fakeFs = target;
      document.dispatchEvent(new Event("fullscreenchange"));
    }
    Element.prototype.requestFullscreen = async function (this: Element) {
      grantFakeFullscreen(this);
    };
    document.exitFullscreen = async () => {
      fakeFs = null;
      document.dispatchEvent(new Event("fullscreenchange"));
    };
  });

  await page.getByTestId("fullscreen").click();
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect(page.getByTestId("fullscreen")).toHaveText("Exit full screen");

  // Exit fires while innerHeight is still 1000; resize to 850 arrives next.
  await page.getByTestId("fullscreen").click();
  await expect(page.getByTestId("fullscreen")).toHaveText("Full screen");
  await page.setViewportSize({ width: 1440, height: 850 });

  await expect
    .poll(() =>
      page.locator(".app-container").evaluate((el) => el.style.getPropertyValue("--layout-height")),
    )
    .toBe("850px");
  const stripBox = (await page.locator(".play-strip").boundingBox())!;
  expect(stripBox.y + stripBox.height).toBeLessThanOrEqual(850.5);
});

test("Create omits Full screen immediately even before workspace CSS loads @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootTutorial(page);
  await expect(page.getByTestId("fullscreen")).toBeVisible();

  // Delay CreateWorkspace so workspace.css has not hidden .play-strip yet when Create starts.
  let releaseWorkspace!: () => void;
  const workspaceGate = new Promise<void>((resolve) => {
    releaseWorkspace = resolve;
  });
  let heldWorkspace = false;
  await page.route("**/CreateWorkspace*", async (route) => {
    heldWorkspace = true;
    await workspaceGate;
    await route.continue();
  });

  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect.poll(() => heldWorkspace).toBe(true);
  await expect(page.getByTestId("fullscreen")).toHaveCount(0);

  releaseWorkspace();
  await expect(page.locator(".play-strip")).toBeHidden();
});

test.describe("play strip geometry with full screen and sound hint", () => {
  test.use({ hasTouch: true });

  test("390px phone and landscape-short strips keep zero overlap or overflow with sound-hint and Full screen @phone", async ({
    page,
  }) => {
    await installLockedAudioAndFullscreen(page);
    await page.setViewportSize({ width: 390, height: 844 });
    await bootTutorial(page);

    await expect(page.getByTestId("sound-hint")).toBeVisible();
    await expect(page.getByTestId("fullscreen")).toBeVisible();
    await expect(page.getByTestId("game-keys")).toBeVisible();
    await expect(page.getByTestId("menu-agent")).toBeVisible();
    expect(await playStripLayoutIssues(page)).toEqual([]);
    await reviewShot(page, "390-strip-fullscreen-sound");

    for (const [width, height] of [
      [844, 390],
      [1063, 815],
      [1440, 900],
    ] as const) {
      await page.setViewportSize({ width, height });
      await expect.poll(() => playStripLayoutIssues(page), `at ${width}×${height}`).toEqual([]);
      if (width === 844 || width === 1063)
        await reviewShot(page, `${width}x${height}-strip-fullscreen-sound`);
    }
  });
});
