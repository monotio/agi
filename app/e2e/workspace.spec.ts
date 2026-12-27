import { workspaceUpdated, workspaceSaved } from "./engineProbe.ts";
import { focusWorkspaceGame, workspaceDocumentEnd } from "./workspaceShared.ts";
import { test, expect, reviewShot } from "./test.ts";
import { isolateStorage, textHook, waitForGameInput } from "./engineProbe.ts";
import type { Page, Locator } from "@playwright/test";
import type { WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { decodePng } from "../../scripts/png.ts";
async function starter(page: Page): Promise<void> {
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await page
    .getByTestId("create-adventure-disclosure")
    .getByLabel("Name", { exact: true })
    .fill("Workspace proof");
  await page.getByTestId("local-create-kind-starter").click();
  await page.getByRole("button", { name: "Start building", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await expect(page.getByTestId("parts-list")).toBeVisible();
}
async function checkpointEditedFiles(page: Page): Promise<void> {
  const revision = await page.evaluate(() => {
    const api = window as unknown as {
      __AGI_PROJECT__: { getSession(): ProjectSession };
    };
    return api.__AGI_PROJECT__.getSession().capture().snapshot.lastAdmissibleBuild!.identity
      .revision;
  });
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  // Play restores an earlier cycle. Durability follows the edited resource
  // revision, not the temporary Create run's increasing cycle counter.
  await expect
    .poll(
      () =>
        page.evaluate((revision) => {
          const keys = Object.keys(localStorage).filter((key) =>
            key.startsWith("monotio_agi.autosave."),
          );
          return keys.some(
            (key) =>
              (
                JSON.parse(localStorage.getItem(key)!) as {
                  game: { identity: { revision: string } };
                }
              ).game.identity.revision === revision,
          );
        }, revision),
      { timeout: 10_000 },
    )
    .toBe(true);
}
test("one running workspace retains editors and opens Focus with a chord @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  await expect(page.locator(".play-area")).toBeVisible();
  const before = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(before);
  await expect(page.getByTestId("studio-commit")).toHaveCount(0);
  await page.getByTestId("workspace-focus").click();
  await expect(page.locator(".play-area")).toBeHidden();
  await expect(page.getByTestId("workspace-show-game")).toBeVisible();
  const focused = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(focused);
  await reviewShot(page, "workspace-picture-focus");
  await page.getByTestId("workspace-show-game").click();
  await page.getByTestId("part-room:1:logic").click();
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
  const logicSource = await page.evaluate(
    () =>
      (
        window as unknown as {
          __AGI_PROJECT__: {
            getSession(): { model: { capture(): { read(key: string): { content: string } } } };
          };
        }
      ).__AGI_PROJECT__
        .getSession()
        .model.capture()
        .read("logic:1").content,
  );
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(
    logicSource + "\n" + Array.from({ length: 60 }, (_, index) => `// Line ${index}\n`).join(""),
  );
  await workspaceUpdated(page);
  await page.locator(".monaco-editor textarea").focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  await page.keyboard.press("Shift+Home");
  // Monaco paints the keyboard selection on its next render frame.
  await expect(page.locator(".monaco-editor .selected-text").first()).toBeVisible();
  const retained = await page.getByTestId("workspace-logic-editor").evaluate((root) => {
    const cursor = root.querySelector<HTMLElement>(".cursor");
    const selection = root.querySelector<HTMLElement>(".selected-text");
    const scroll = root.querySelector<HTMLElement>(".scrollbar.vertical .slider");
    return {
      cursor: cursor && { top: cursor.style.top, left: cursor.style.left },
      selection: selection?.style.cssText,
      scroll: scroll && { top: scroll.style.top, height: scroll.style.height },
    };
  });
  expect(retained.cursor).toBeTruthy();
  expect(retained.selection).toBeTruthy();
  expect(Number.parseFloat(retained.scroll?.top ?? "0")).toBeGreaterThan(0);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.locator(".play-strip")).toBeVisible();
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect(page.locator(".play-strip")).toBeHidden();
  await expect
    .poll(() =>
      page.getByTestId("workspace-logic-editor").evaluate((root) => {
        const cursor = root.querySelector<HTMLElement>(".cursor");
        const selection = root.querySelector<HTMLElement>(".selected-text");
        const scroll = root.querySelector<HTMLElement>(".scrollbar.vertical .slider");
        return {
          cursor: cursor && { top: cursor.style.top, left: cursor.style.left },
          selection: selection?.style.cssText,
          scroll: scroll && { top: scroll.style.top, height: scroll.style.height },
        };
      }),
    )
    .toEqual(retained);
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("if (");
  await expect(page.getByTestId("workspace-status-problems")).toBeVisible();
  await workspaceSaved(page);
  // Start the workspace chord outside Monaco's completion popup. Escape in
  // the editor dismisses that popup before the workspace's two-key sequence.
  await page.getByTestId("workspace-focus").focus();
  await expect(page.locator(".suggest-widget.visible")).toBeHidden();
  await page.keyboard.press("ControlOrMeta+k");
  await page.keyboard.press("z");
  await expect(page.getByTestId("workspace-show-game")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await expect(page.locator(".play-area")).toBeVisible();
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.getByTestId("workspace-editor")).toBeHidden();
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect(page.getByTestId("workspace-status-problems")).toBeVisible();
});
for (const [width, height] of [
  [1440, 900],
  [1063, 815],
] as const) {
  test(`a blank game shows its start inside the game screen of the Create frame at ${width}${width === 1440 ? " @webkit-desktop" : ""}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await isolateStorage(page);
    await page.goto("/#create-adventure");
    await page.getByTestId("local-create-kind-blank").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    const screen = page.locator(".screen");
    await expect(screen).toBeVisible();
    await expect(screen.getByText("Nothing to play yet.", { exact: true })).toBeVisible();
    const box = async (locator: Locator) => (await locator.boundingBox())!;
    expect((await box(page.getByTestId("empty-project-stage"))).y).toBe(0);
    const blankScreen = await box(screen);
    const blankParts = await box(page.getByTestId("parts-list"));
    for (const button of [
      page.getByTestId("empty-add-room"),
      page.getByTestId("empty-boilerplate"),
    ]) {
      await expect(button).toBeVisible();
      const inner = await box(button);
      expect(inner.x).toBeGreaterThanOrEqual(blankScreen.x);
      expect(inner.y).toBeGreaterThanOrEqual(blankScreen.y);
      expect(inner.x + inner.width).toBeLessThanOrEqual(blankScreen.x + blankScreen.width);
      expect(inner.y + inner.height).toBeLessThanOrEqual(blankScreen.y + blankScreen.height);
    }
    await page.getByTestId("empty-add-room").click();
    await expect(page.getByTestId("picture-studio")).toBeVisible();
    await expect.poll(async () => (await textHook(page)).room).toBe(1);
    // Create keeps the Play strip hidden, also when the blank stage loaded its styles first.
    await expect(page.locator(".play-strip")).toBeHidden();
    // Opening the room replaces the mock editor and changes the grid. The live
    // stage can still use its previous ResizeObserver measurement for a frame;
    // the rule is the steady frame, held across two samples, not that transient.
    let roomScreen = blankScreen;
    let roomParts = blankParts;
    let prior: { screen: typeof blankScreen; parts: typeof blankParts } | undefined;
    await expect
      .poll(async () => {
        const screen = await box(page.locator(".screen"));
        const parts = await box(page.getByTestId("parts-list"));
        const fits =
          Math.abs(parts.width - blankParts.width) <= 1 &&
          (["x", "y", "width", "height"] as const).every(
            (side) => Math.abs(screen[side] - blankScreen[side]) <= 4,
          );
        const before = prior;
        const held =
          before !== undefined &&
          Math.abs(parts.width - before.parts.width) <= 0.5 &&
          (["x", "y", "width", "height"] as const).every(
            (side) => Math.abs(screen[side] - before.screen[side]) <= 0.5,
          );
        prior = { screen, parts };
        if (fits && held) {
          roomScreen = screen;
          roomParts = parts;
          return true;
        }
        return false;
      })
      .toBe(true);
    expect(Math.abs(blankParts.width - roomParts.width)).toBeLessThanOrEqual(1);
    for (const side of ["x", "y", "width", "height"] as const)
      expect(Math.abs(blankScreen[side] - roomScreen[side]), side).toBeLessThanOrEqual(4);
  });
}

test("Focus game waits for input readiness and respects a later focus choice @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  const command = page.getByTestId("input-line");
  await expect(command).toBeVisible();
  await expect(command).toBeEnabled();
  await expect(page.getByTestId("workspace-agent")).toBeEnabled();
  for (const chooseParts of [false, true]) {
    // Keep worker delivery outside this microtask sequence so the disabled
    // render and the ready render exercise the same focus request deterministically.
    const result = await page.evaluate(async (chooseParts) => {
      const state = window.__AGI_STATE__!;
      state.inputReady = false;
      await Promise.resolve();
      const input = document.getElementById("game-command") as HTMLInputElement;
      const disabled = input.disabled;
      const key = new KeyboardEvent("keydown", {
        key: "`",
        code: "Backquote",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(key);
      await Promise.resolve();
      const parts = document.querySelector<HTMLElement>('[data-testid="part-room:1:picture:1"]')!;
      if (chooseParts) parts.focus();
      state.inputReady = true;
      await Promise.resolve();
      return {
        disabled,
        handled: key.defaultPrevented,
        focused: document.activeElement === (chooseParts ? parts : input),
      };
    }, chooseParts);
    expect(result).toEqual({ disabled: true, handled: true, focused: true });
  }
});

test("drawing, LOGIC and VIEW edit MAIN, Undo spans editors, reload keeps edits @webkit-desktop", async ({
  page,
}, info) => {
  if (info.project.name === "desktop-webkit") {
    // Editing all three parts, undoing and reloading took up to 44.7 seconds under load.
    info.setTimeout(135_000);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const probe = () =>
    page.evaluate(() => {
      const session = (
        window as unknown as {
          __AGI_PROJECT__: {
            getSession(): {
              runToken: string;
              capture(): { history: { commits: unknown[] } };
            } | null;
          };
        }
      ).__AGI_PROJECT__.getSession();
      return (
        session && { token: session.runToken, commits: session.capture().history.commits.length }
      );
    });
  // The room and Parts can appear before the async project session opens.
  await expect.poll(probe).not.toBeNull();
  const original = (await probe())!;
  await page.getByTestId("part-room:1:picture:1").click();
  const studio = page.getByTestId("picture-studio");
  await studio.locator('[data-tool="rect"]').click();
  await studio.getByTestId("studio-tool-filled").check();
  await studio.locator('.workspace-palette [data-colour="4"]').click();
  const box = (await studio.locator(".studio-pane").boundingBox())!;
  const zoom = box.height / 168;
  await page.mouse.move(box.x + 20.5 * 2 * zoom, box.y + 110.5 * zoom);
  await page.mouse.down();
  await page.mouse.move(box.x + 24.5 * 2 * zoom, box.y + 114.5 * zoom, { steps: 4 });
  await page.mouse.up();
  await workspaceUpdated(page);
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]))
    .toBe(4);
  await reviewShot(page, "workspace-picture");
  await page.getByTestId("workspace-focus").click();
  await studio.locator('[data-tool="brush"]').click();
  const focusBox = (await studio.locator(".studio-pane").boundingBox())!;
  await page.mouse.click(
    focusBox.x + 30.5 * 2 * (focusBox.height / 168),
    focusBox.y + 110.5 * (focusBox.height / 168),
  );
  await workspaceUpdated(page);
  await page.getByTestId("workspace-show-game").click();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[110 * 160 + 30]))
    .toBe(4);
  await page.getByTestId("part-room:1:logic").click();
  const source = await page.evaluate(
    () =>
      (
        window as unknown as {
          __AGI_PROJECT__: {
            getSession(): { model: { capture(): { read(key: string): { content: string } } } };
          };
        }
      ).__AGI_PROJECT__
        .getSession()
        .model.capture()
        .read("logic:1").content,
  );
  await page.getByTestId("workspace-focus").click();
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(
    source.replace(
      "You stand in a sunny clearing. A path leads past a grey cottage and a big leafy tree.",
      "A red flower grows.",
    ),
  );
  await workspaceUpdated(page);
  await page.getByTestId("workspace-show-game").click();
  await focusWorkspaceGame(page);
  await page.keyboard.type("look");
  await expect(page.getByRole("textbox", { name: "Game command", exact: true })).toHaveValue(
    "look",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await textHook(page)).rows.join("\n"))
    .toContain("A red flower grows.");
  await page.keyboard.press("Enter");
  await page.getByTestId("part-view:0").click();
  const view = page.getByTestId("view-studio");
  await expect(view).toBeVisible();
  await view.locator('[data-loop="2"][data-cel="0"]').click();
  await view.getByTestId("view-palette").locator('[data-colour="4"]').click();
  const cel = (await view.getByTestId("view-canvas").boundingBox())!;
  const hero = await page.evaluate(async () => {
    const api = (
      window as unknown as {
        __AGI_PROJECT__: {
          query(type: "objects"): Promise<
            {
              num: number;
              x: number;
              y: number;
              width: number;
              height: number;
              loop: number;
              cel: number;
            }[]
          >;
        };
      }
    ).__AGI_PROJECT__;
    return (await api.query("objects")).find((object) => object.num === 0)!;
  });
  expect(hero.loop).toBe(2);
  expect(hero.cel).toBe(0);
  const pixel =
    (hero.y - hero.height + 1 + Math.floor(hero.height * 0.45)) * 160 +
    hero.x +
    Math.floor(hero.width * 0.45);
  const previousEgoPixel = await page.evaluate(
    (index) => window.__AGI_FRAME__?.()?.visual[index],
    pixel,
  );
  expect(previousEgoPixel).not.toBe(4);
  await page.mouse.click(cel.x + cel.width * 0.45, cel.y + cel.height * 0.45);
  await workspaceUpdated(page);
  await expect
    .poll(() => page.evaluate((index) => window.__AGI_FRAME__?.()?.visual[index], pixel))
    .toBe(4);
  await expect.poll(async () => (await probe())?.commits).toBe(original.commits + 4);
  expect((await probe())?.token).toBe(original.token);
  await reviewShot(page, "workspace-view");
  await page.getByTestId("workspace-undo").click();
  await expect
    .poll(() => page.evaluate((index) => window.__AGI_FRAME__?.()?.visual[index], pixel))
    .toBe(previousEgoPixel);
  await page.getByTestId("workspace-undo").click();
  await page.getByTestId("workspace-undo").click();
  await page.getByTestId("workspace-undo").click();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]))
    .not.toBe(4);
  for (let i = 0; i < 4; i++) await page.getByTestId("workspace-redo").click();
  await workspaceUpdated(page);
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]))
    .toBe(4);
  await checkpointEditedFiles(page);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await page.reload();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[112 * 160 + 22]))
    .toBe(4);
  await expect
    .poll(() => page.evaluate((index) => window.__AGI_FRAME__?.()?.visual[index], pixel))
    .toBe(4);
  await focusWorkspaceGame(page);
  await page.keyboard.type("look");
  await expect(page.getByRole("textbox", { name: "Game command", exact: true })).toHaveValue(
    "look",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await textHook(page)).rows.join("\n"))
    .toContain("A red flower grows.");
});

for (const size of [{ width: 1440, height: 900 }]) {
  test(`workspace review at ${size.width}×${size.height} @webkit-desktop`, async ({ page }) => {
    await page.setViewportSize(size);
    await starter(page);
    const shot = (name: string) =>
      reviewShot(page, `${test.info().project.name || "chromium"}-${size.width}-${name}`);
    await page.getByTestId("part-room:1:picture:1").click();
    await expect(page.getByTestId("picture-studio")).toBeVisible();
    await shot("picture");
    await page.getByTestId("workspace-focus").click();
    await shot("picture-focus");
    await page.getByTestId("workspace-show-game").click();
    // Headings explain themselves: the heading is the trigger, with no ? icon.
    await expect(page.getByTestId("explain-parts-rooms")).toHaveText("ROOMS");
    await expect(page.getByTestId("parts-list").getByText("?", { exact: true })).toHaveCount(0);
    await page.getByTestId("explain-parts-rooms").focus();
    await expect(page.getByTestId("explain-pop")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByTestId("explain-parts-rooms").click();
    await expect(page.getByTestId("explain-pop")).toBeVisible();
    await shot("parts-help");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("explain-pop")).toBeHidden();
    await page.getByTestId("part-room:1:logic").click();
    await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
    await page.locator(".monaco-editor").click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.insertText("if (");
    await expect(page.getByTestId("workspace-status-problems")).toBeVisible();
    await workspaceSaved(page);
    await page.keyboard.press("ControlOrMeta+j");
    await expect(page.getByTestId("workspace-problems")).toBeVisible();
    await shot("logic-error");
    await page.getByTestId("project-tab-logic:1").click();
    await page.getByTestId("workspace-focus").click();
    await expect
      .poll(async () => (await page.locator(".monaco-editor").boundingBox())?.width ?? 0)
      .toBeGreaterThan(size.width - 10);
    await shot("logic-focus");
    await expect(page.getByTestId("workspace-problems")).toBeHidden();
    await page.getByTestId("workspace-show-game").click();
    await page.getByTestId("part-view:0").click();
    await expect(page.getByTestId("view-studio")).toBeVisible();
    const editorBox = (await page.getByTestId("workspace-editor").boundingBox())!;
    expect(editorBox.y + editorBox.height).toBeGreaterThanOrEqual(size.height - 1);
    await shot("view");
    await page.getByTestId("part-words").click();
    await shot("words");
    await page.getByRole("radio", { name: "Play", exact: true }).click();
    await shot("play");
    await page.getByTestId("btn-exit").click();
    await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.phase)).toBe("idle");
    // Leaving goes back to Home's own step a moment later; an address typed before that is lost.
    await expect
      .poll(() => page.evaluate(() => (history.state as { stepsAdded: number }).stepsAdded))
      .toBe(0);
    await page.goto("/#create-adventure");
    await page
      .getByTestId("create-adventure-disclosure")
      .getByLabel("Name", { exact: true })
      .fill("Empty workspace");
    await page.getByTestId("local-create-kind-blank").click();
    await page.getByRole("button", { name: "Start building", exact: true }).click();
    await expect(
      page.locator(".screen").getByText("Nothing to play yet.", { exact: true }),
    ).toBeVisible();
    await shot("empty");
  });
}

test("background draft saving keeps Undo available @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await workspaceSaved(page);
  await page.getByTestId("part-notes").click();
  const notes = page.getByRole("textbox", { name: "Game notes", exact: true });
  const original = await notes.inputValue();
  const gate = await page.evaluateHandle(() => {
    const descriptor = Object.getOwnPropertyDescriptor(IDBTransaction.prototype, "oncomplete")!;
    const put = IDBObjectStore.prototype.put;
    const drafts = new WeakSet<IDBTransaction>();
    let acknowledge: (() => void) | undefined;
    let started: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      started = resolve;
    });
    IDBObjectStore.prototype.put = function (value: unknown, key?: IDBValidKey) {
      if ((value as { projectId?: string }).projectId?.startsWith("part-drafts/"))
        drafts.add(this.transaction);
      return put.call(this, value, key);
    };
    Object.defineProperty(IDBTransaction.prototype, "oncomplete", {
      ...descriptor,
      set(this: IDBTransaction, callback: (this: IDBTransaction, event: Event) => void) {
        descriptor.set!.call(this, (event: Event) => {
          if (drafts.has(this) && !acknowledge) {
            acknowledge = () => callback.call(this, event);
            started?.();
          } else callback.call(this, event);
        });
      },
    });
    return {
      waiting,
      finish() {
        IDBObjectStore.prototype.put = put;
        Object.defineProperty(IDBTransaction.prototype, "oncomplete", descriptor);
        acknowledge?.();
      },
    };
  });
  try {
    await notes.fill("A pending thought");
    await gate.evaluate(async ({ waiting }) => {
      const api = window as unknown as { __AGI_PROJECT__: { getSession(): ProjectSession } };
      void api.__AGI_PROJECT__.getSession().drafts().flush();
      await waiting;
    });
    await expect(page.getByTestId("workspace-undo")).toBeEnabled();
    await page.getByTestId("workspace-undo").click();
    await expect(notes).toHaveValue(original);
  } finally {
    await gate.evaluate((value) => value.finish());
    await gate.dispose();
  }
  await workspaceSaved(page);
  await page.getByTestId("workspace-redo").click();
  await expect(notes).toHaveValue("A pending thought");
  await workspaceSaved(page);
});

test("typing in Notes and LOGIC starts a new Undo step after focus left the editor @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-notes").click();
  const notes = page.getByRole("textbox", { name: "Game notes", exact: true });
  const original = await notes.inputValue();
  await notes.fill("First thought");
  await page.getByTestId("workspace-undo").focus();
  await notes.focus();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText(" continued");
  await expect(notes).toHaveValue("First thought continued");
  await page.getByTestId("workspace-undo").click();
  await workspaceSaved(page);
  await expect(notes).toHaveValue("First thought");
  await page.getByTestId("workspace-undo").click();
  await workspaceSaved(page);
  await expect(notes).toHaveValue(original);
  await page.getByTestId("workspace-redo").click();
  await workspaceSaved(page);
  await expect(notes).toHaveValue("First thought");
  await page.getByTestId("workspace-redo").click();
  await workspaceSaved(page);
  await expect(notes).toHaveValue("First thought continued");
  await page.getByTestId("part-room:1:logic").click();
  const input = page.locator(".monaco-editor textarea");
  await input.focus();
  await workspaceDocumentEnd(page);
  await page.keyboard.insertText("\n// First thought");
  // Both focus moves occur before a deferred editor blur notification can run.
  await input.evaluate((element) => {
    document.querySelector<HTMLElement>('[data-testid="workspace-undo"]')!.focus();
    (element as HTMLElement).focus();
  });
  await page.keyboard.insertText(" continued");
  await page.getByTestId("workspace-undo").click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const api = window as unknown as {
          __AGI_PROJECT__: {
            getSession(): { drafts(): { changes(): { key: string; content: string }[] } };
          };
        };
        return api.__AGI_PROJECT__
          .getSession()
          .drafts()
          .changes()
          .find((c) => c.key === "logic:1")?.content;
      }),
    )
    .toMatch(/\/\/ First thought$/);
  await expect(page.locator(".monaco-editor")).toContainText("// First thought");
  await expect(page.locator(".monaco-editor")).not.toContainText("// First thought continued");
});

async function tabTo(page: Page, target: Locator): Promise<void> {
  // Async panels must finish rendering their control before the native walk.
  await expect(target).toBeVisible();
  // Safari's Option+Tab visits buttons as well as text controls.
  const backwards = await target.evaluateAll((elements) => {
    const active = document.activeElement;
    return (
      !!active &&
      elements.some(
        (element) => !!(active.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_PRECEDING),
      )
    );
  });
  const tab = [
    page.context().browser()?.browserType().name() === "webkit" ? "Alt" : "",
    backwards ? "Shift" : "",
    "Tab",
  ]
    .filter(Boolean)
    .join("+");
  // Observe each native focus move once. Element identity stays stable when
  // live editor updates insert or remove other nodes in the document.
  const visited = await page.evaluateHandle(() => new Set<Element>());
  try {
    for (;;) {
      const state = await target.evaluateAll((elements, visited) => {
        const active = document.activeElement;
        if (elements.some((element) => element === active)) return "reached";
        if (!active || visited.has(active))
          return `cycle:${active ? `${active.tagName}[data-testid=${active.getAttribute("data-testid")}]` : "null"}`;
        visited.add(active);
        return "continue";
      }, visited);
      if (state === "reached") return;
      if (state.startsWith("cycle:")) throw new Error(`Keyboard cannot reach ${target} (${state})`);
      await page.keyboard.press(tab);
    }
  } finally {
    await visited.dispose();
  }
}
async function keyboardOpen(page: Page, query: string): Promise<void> {
  await page.keyboard.press("ControlOrMeta+p");
  await expect(page.getByRole("combobox", { name: "Quick open" })).toBeFocused();
  await page.keyboard.type(query);
  await expect(page.getByRole("option").first()).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Quick open" })).toBeHidden();
}
test("keyboard authors all three parts, undoes across them and reloads @webkit-desktop", async ({
  page,
}) => {
  // The complete journey measures about 100s with two Linux WebKit workers.
  // Keep the whole-test budget at three times that baseline.
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/#create-adventure");
  await tabTo(
    page,
    page.getByTestId("create-adventure-disclosure").getByLabel("Name", { exact: true }),
  );
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText("Keyboard workspace");
  await tabTo(page, page.getByTestId("local-create-kind-starter"));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByRole("button", { name: "Start building", exact: true }));
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-adventure-disclosure")).toBeHidden();
  await expect(page.getByTestId("input-line")).toBeEnabled();
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  await keyboardOpen(page, "PICTURE 1");
  const studio = page.getByTestId("picture-studio");
  await expect(studio).toBeVisible();
  await tabTo(page, studio.locator(".studio__stage"));
  await page.keyboard.press("b");
  await tabTo(page, studio.locator('.workspace-palette [tabindex="0"]'));
  for (
    let i = 0;
    i < 16 &&
    (await page.evaluate(() => document.activeElement?.getAttribute("data-colour"))) !== "4";
    i++
  )
    await page.keyboard.press("ArrowRight");
  await tabTo(page, studio.locator(".studio__stage"));
  await page.keyboard.press("b");
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await workspaceUpdated(page);
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[84 * 160 + 80]))
    .toBe(4);
  await keyboardOpen(page, "LOGIC 1");
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
  const source = await page.evaluate(
    () =>
      (
        window as unknown as {
          __AGI_PROJECT__: {
            getSession(): { model: { capture(): { read(k: string): { content: string } } } };
          };
        }
      ).__AGI_PROJECT__
        .getSession()
        .model.capture()
        .read("logic:1").content,
  );
  await tabTo(page, page.locator(".monaco-editor textarea"));
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.insertText(
    source.replace(
      "You stand in a sunny clearing. A path leads past a grey cottage and a big leafy tree.",
      "Keyboard flower.",
    ),
  );
  await workspaceUpdated(page);
  await focusWorkspaceGame(page);
  await page.keyboard.type("look");
  await expect(page.getByRole("textbox", { name: "Game command", exact: true })).toHaveValue(
    "look",
  );
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await textHook(page)).rows.join("\n"))
    .toContain("Keyboard flower.");
  await page.keyboard.press("Enter");
  await waitForGameInput(page);
  const parts = page.getByTestId("parts-list");
  await page.keyboard.press("Shift+F6");
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
  await page.keyboard.press("Shift+F6");
  await expect(parts).toBeFocused();
  await keyboardOpen(page, "VIEW 0");
  const view = page.getByTestId("view-studio");
  await expect(view).toBeVisible();
  await expect(view).toBeFocused();
  await tabTo(page, view.locator('[data-loop][data-cel][tabindex="0"]'));
  const currentLoop = Number(
    await page.evaluate(() => document.activeElement?.getAttribute("data-loop")),
  );
  for (let i = currentLoop; i < 2; i++) await page.keyboard.press("ArrowDown");
  await tabTo(page, view.locator('[data-testid="view-palette"] [tabindex="0"]'));
  for (
    let i = 0;
    i < 16 &&
    (await page.evaluate(() => document.activeElement?.getAttribute("data-colour"))) !== "4";
    i++
  )
    await page.keyboard.press("ArrowRight");
  const hero = await page.evaluate(async () => {
    const api = (
      window as unknown as {
        __AGI_PROJECT__: {
          query(type: "objects"): Promise<
            {
              num: number;
              x: number;
              y: number;
              width: number;
              height: number;
              loop: number;
              cel: number;
            }[]
          >;
        };
      }
    ).__AGI_PROJECT__;
    return (await api.query("objects")).find((object) => object.num === 0)!;
  });
  expect(hero.loop).toBe(2);
  const pixel =
    (hero.y - hero.height + 1 + Math.floor(hero.height / 2)) * 160 +
    hero.x +
    Math.floor(hero.width / 2);
  const beforePixel = await page.evaluate(
    (index) => window.__AGI_FRAME__?.()?.visual[index],
    pixel,
  );
  expect(beforePixel).not.toBe(4);
  await tabTo(page, view.getByTestId("view-stage"));
  await page.keyboard.press("b");
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await workspaceUpdated(page);
  await expect
    .poll(() => page.evaluate((index) => window.__AGI_FRAME__?.()?.visual[index], pixel))
    .toBe(4);
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.getByTestId("workspace-redo")).toBeEnabled();
  }
  await expect
    .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[84 * 160 + 80]))
    .not.toBe(4);
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("ControlOrMeta+Shift+z");
    await expect(page.getByTestId("workspace-undo")).toBeEnabled();
  }
  await workspaceUpdated(page);
  await checkpointEditedFiles(page);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  const addGameState = parts.getByTestId("add-game-state");
  const releaseView = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname.endsWith("/src/studio/view/ViewStudio.vue"),
    async (route) => {
      await releaseView.promise;
      await route.continue();
    },
  );
  try {
    await page.reload();
    await expect(parts).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => window.__AGI_FRAME__?.()?.visual[84 * 160 + 80]))
      .toBe(4);
    await expect
      .poll(() => page.evaluate((index) => window.__AGI_FRAME__?.()?.visual[index], pixel))
      .toBe(4);
    await focusWorkspaceGame(page);
    await page.keyboard.type("look");
    await expect(page.getByRole("textbox", { name: "Game command", exact: true })).toHaveValue(
      "look",
    );
    await page.keyboard.press("Enter");
    await expect
      .poll(async () => (await textHook(page)).rows.join("\n"))
      .toContain("Keyboard flower.");
    await page.keyboard.press("Enter");
    // The game takes its prompt back before the focus-zone shortcuts move focus off it.
    await waitForGameInput(page);
    // Use the workspace's focus-zone shortcut before the header's native Tab walk.
    await page.keyboard.press("Shift+F6");
    await expect(page.getByTestId("workspace-editor")).toBeFocused();
    await page.keyboard.press("Shift+F6");
    await expect(parts).toBeFocused();
    await expect(page.locator(".focus-zone-announcement")).toHaveText("Parts focused");
    await tabTo(page, addGameState);
    await expect(addGameState).toBeFocused();
    await expect(view).toBeHidden();
  } finally {
    releaseView.resolve();
  }
  // The restored editor can finish loading while the player uses a Parts control.
  await expect(view).toBeVisible();
  await expect(addGameState).toBeFocused();
  await expect(parts).toHaveAttribute("data-focus-zone-active", "");
  await expect(page.locator(".focus-zone-announcement")).toHaveText("Parts focused");
  const exit = page.getByTestId("btn-exit");
  await tabTo(page, exit);
  await expect(exit).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.phase)).toBe("idle");
});

test("Quick open moves focus from Game command into PICTURE, VIEW and LOGIC @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const command = page.getByRole("textbox", { name: "Game command", exact: true });
  for (const [query, studio] of [
    ["VIEW 0", "view-studio"],
    ["PICTURE 1", "picture-studio"],
    ["VIEW 0", "view-studio"],
  ] as const) {
    await focusWorkspaceGame(page);
    await expect(command).toBeFocused();
    await keyboardOpen(page, query);
    await expect(page.getByTestId(studio)).toBeVisible();
    await expect(page.getByTestId(studio)).toBeFocused();
  }
  // Tab stays in the game while the game has the keyboard, so LOGIC takes it too.
  await focusWorkspaceGame(page);
  await keyboardOpen(page, "LOGIC 1");
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
  await expect(page.getByTestId("workspace-editor")).toBeFocused();
});

test("Quick open survives passive focus loss and respects later typing @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const command = page.getByRole("textbox", { name: "Game command", exact: true });
  for (const [query, part, file, studio, typeCommand] of [
    ["VIEW 0", "view:0", "/src/studio/view/ViewStudio.vue", "view-studio", false],
    ["PICTURE 1", "picture:1", "/src/studio/PictureStudio.vue", "picture-studio", true],
  ] as const) {
    const releaseStudio = Promise.withResolvers<void>();
    await page.route(
      (url) => url.pathname.endsWith(file),
      async (route) => {
        await releaseStudio.promise;
        await route.continue();
      },
    );
    try {
      await focusWorkspaceGame(page);
      await keyboardOpen(page, query);
      await expect(page.getByTestId(`project-tab-${part}`)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(command).toBeFocused();
      if (typeCommand) {
        // Text input can arrive without a keydown, as it does from an input method.
        await page.keyboard.insertText("look");
      } else {
        await command.blur();
        await expect
          .poll(() => page.evaluate(() => document.activeElement === document.body))
          .toBe(true);
      }
      await expect(page.getByTestId(studio)).toBeHidden();
    } finally {
      releaseStudio.resolve();
    }
    await expect(page.getByTestId(studio)).toBeVisible();
    await expect(typeCommand ? command : page.getByTestId(studio)).toBeFocused();
    if (typeCommand) await expect(command).toHaveValue("look");
  }
});

test("Quick open focuses retained studios and respects a later Tab during loading @webkit-desktop", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  const parts = page.getByTestId("parts-list");
  const addGameState = parts.getByTestId("add-game-state");
  const view = page.getByTestId("view-studio");
  const releaseView = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname.endsWith("/src/studio/view/ViewStudio.vue"),
    async (route) => {
      await releaseView.promise;
      await route.continue();
    },
  );
  try {
    await focusWorkspaceGame(page);
    await page.keyboard.press("Shift+F6");
    await expect(parts).toBeFocused();
    await keyboardOpen(page, "VIEW 0");
    await expect(page.getByTestId("project-tab-view:0")).toHaveAttribute("aria-selected", "true");
    await expect(parts).toBeFocused();
    await tabTo(page, addGameState);
    await expect(view).toBeHidden();
  } finally {
    releaseView.resolve();
  }
  await expect(view).toBeVisible();
  await expect(addGameState).toBeFocused();

  await keyboardOpen(page, "PICTURE 1");
  await expect(page.getByTestId("picture-studio")).toBeFocused();
  await expect(view).toBeAttached();
  await expect(view).toBeHidden();
  await page.keyboard.press("Shift+F6");
  await expect(parts).toBeFocused();
  await keyboardOpen(page, "VIEW 0");
  await expect(view).toBeFocused();

  await keyboardOpen(page, "LOGIC 1");
  await expect(page.getByTestId("workspace-logic-editor")).toBeVisible();
  const pictureTab = page.getByTestId("project-tab-picture:1");
  const viewTab = page.getByTestId("project-tab-view:0");
  await pictureTab.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(viewTab).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(viewTab).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("ArrowRight");
  await expect(pictureTab).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("project-tab-logic:1")).toBeFocused();

  await pictureTab.click();
  await expect(pictureTab).toHaveAttribute("aria-selected", "true");
  await expect(pictureTab).toBeFocused();
  await keyboardOpen(page, "PICTURE 1");
  await expect(page.getByTestId("picture-studio")).toBeFocused();
});

test("keyboard creates a Blank game and adds its first room @webkit-desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await isolateStorage(page);
  await page.goto("/");
  await tabTo(page, page.getByRole("button", { name: "Make a new game", exact: true }));
  await page.keyboard.press("Enter");
  await tabTo(page, page.getByTestId("local-create-kind-starter"));
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("local-create-kind-blank")).toBeFocused();
  await tabTo(page, page.getByRole("button", { name: "Start building", exact: true }));
  await page.keyboard.press("Enter");
  await expect(
    page.locator(".screen").getByText("Nothing to play yet.", { exact: true }),
  ).toBeVisible();
  await tabTo(page, page.getByTestId("empty-add-room"));
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("parts-list")).toBeVisible();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
});

test("adding a room leaves play in place until Update enters it", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page
    .getByTestId("parts-list")
    .getByRole("button", { name: "Add a room", exact: true })
    .click();
  const rename = page.getByTestId("room-rename-input");
  await expect(rename).toBeVisible();
  await rename.fill("Garden");
  await rename.press("Enter");
  await expect(page.getByTestId("part-room:2:picture:2")).toBeVisible();
  await page.getByTestId("part-room:2:picture:2").click();
  await expect(page.getByTestId("picture-studio")).toBeVisible();
  expect((await textHook(page)).room).toBe(1);
  const action = page.getByTestId("workspace-update");
  await expect(action).toBeVisible();
  await expect(action).toHaveAccessibleName("Update and play Garden");
  await action.click();
  await expect(page.getByTestId("picture-studio").locator(".studio-pane")).toBeVisible();
  // Restart creates a new run with its own cycle counter.
  await expect.poll(async () => (await textHook(page)).room).toBe(2);
  await expect(action).toHaveAccessibleName("Restart Garden");
  const cycle = (await textHook(page)).cycle;
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(cycle);
  await expect(page.getByTestId("picture-studio")).not.toHaveClass(/is-live-game/);
  await expect(page.getByTestId("picture-studio").locator(".play-area")).toHaveCount(0);
  await expect(page.locator(".play-area")).toBeVisible();
  const bar = page.getByTestId("workspace-game-bar");
  await expect(bar).toBeVisible();
  await expect(bar.getByTestId("workspace-room")).toContainText("Garden");
  await workspaceUpdated(page);
});

test("Tab opens the Starter's inventory and keeps the keyboard in the game", async ({ page }) => {
  await starter(page);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const state = await (
          window as unknown as { __AGI_PROJECT__: { query: WorkerQueryFn } }
        ).__AGI_PROJECT__.query("state");
        return state?.room === 1 && state.inputEnabled;
      }),
    )
    .toBe(true);
  const command = page.locator("#game-command");
  await command.focus();
  await expect(command).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(command).toBeFocused();
  await expect.poll(async () => (await textHook(page)).modal).toBe("inventory");
});

test("Home Continue resumes the Starter in its room", async ({ page }) => {
  await starter(page);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page.locator("#game-command")).toBeFocused();
  const before = (await textHook(page)).egoX;
  await page.keyboard.press("Control+`");
  await page.keyboard.down("ArrowRight");
  await expect.poll(async () => (await textHook(page)).egoX).toBeGreaterThan(before + 6);
  await page.keyboard.up("ArrowRight");
  const position = (await textHook(page)).egoX;
  await page.getByTestId("btn-exit").click();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.phase)).toBe("idle");
  await page.getByRole("button", { name: "Continue Workspace proof", exact: true }).click();
  await expect.poll(async () => (await textHook(page)).room).toBe(1);
  const resumed = (await textHook(page)).cycle;
  expect((await textHook(page)).egoX).toBeGreaterThanOrEqual(position);
  await expect.poll(async () => (await textHook(page)).cycle).toBeGreaterThan(resumed);
});

test("tabs persist until closed, close uses the keyboard or the tab's ×", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-room:1:picture:1").click();
  await expect(page.getByTestId("project-tab-picture:1")).toBeVisible();
  // Choosing another part adds a tab; the first stays open.
  await page.getByTestId("part-view:0").click();
  await expect(page.getByTestId("project-tab-picture:1")).toBeVisible();
  await expect(page.getByTestId("project-tab-view:0")).toBeVisible();
  await page.getByTestId("part-words").click();
  await expect(page.getByTestId("project-tab-view:0")).toBeVisible();
  await expect(page.getByTestId("project-tab-words")).toBeVisible();
  await page.getByTestId("part-room:1:logic").click();
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("\n// Edited");
  // The browser keeps Mod+W for its own tab; Delete closes the focused editor tab.
  await page.getByTestId("project-tab-logic:1").press("Delete");
  await expect(page.getByTestId("project-tab-logic:1")).toHaveCount(0);
  const parts = await page
    .locator("[data-part-row]")
    .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid")!));
  for (const id of parts) await page.getByTestId(id).dblclick();
  await page.getByTestId("part-inventory").click();
  const strip = page.getByTestId("project-studio-tabs");
  await expect
    .poll(() => strip.evaluate((root) => root.scrollWidth - root.clientWidth))
    .toBeGreaterThan(0);
  await expect.poll(() => strip.evaluate((root) => root.scrollLeft)).toBeGreaterThan(0);
  const stripBox = (await strip.boundingBox())!;
  const active = (await strip.getByRole("tab", { selected: true }).boundingBox())!;
  expect(active.x).toBeGreaterThanOrEqual(stripBox.x);
  expect(active.x + active.width).toBeLessThanOrEqual(stripBox.x + stripBox.width);
});

test("Undo and History restore apply while a game message waits", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await starter(page);
  await page.getByTestId("part-room:1:logic").click();
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("\n// Instant Undo");
  await workspaceUpdated(page);
  await page.keyboard.press("Control+`");
  await page.keyboard.type("look");
  await page.keyboard.press("Enter");
  // The 30-column print window wraps the line after "sunny" (docs/fidelity.md F-text-01).
  await expect.poll(async () => (await textHook(page)).rows.join("\n")).toMatch(/sunny\s+clearing/);
  await page.getByTestId("workspace-undo").click();
  await expect(page.locator(".monaco-editor")).not.toContainText("Instant Undo");
  await expect(page.getByTestId("workspace-redo")).toBeEnabled();
  await expect(page.getByTestId("workspace-live")).toBeVisible();
  await expect(page.getByTestId("workspace-live")).toHaveText("Now");
  // The message stays open: the change does not show when the room starts.
  expect((await textHook(page)).rows.join("\n")).toMatch(/sunny\s+clearing/);
  await page.getByTestId("workspace-redo").click();
  await expect(page.locator(".monaco-editor")).toContainText("Instant Undo");
  await page.getByTestId("workspace-saved").click();
  const restore = page
    .getByTestId("workspace-history")
    .getByRole("button", { name: "Restore", exact: true })
    .last();
  await expect(restore).toBeEnabled();
  await restore.click();
  await expect(page.locator(".monaco-editor")).not.toContainText("Instant Undo");
  const closeHistory = page
    .getByTestId("workspace-history")
    .getByRole("button", { name: "Close", exact: true });
  await expect(closeHistory).toBeVisible();
  await closeHistory.click();
  await page.locator(".monaco-editor").click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("\n// Latest while waiting");
  await workspaceSaved(page);
  await page.getByTestId("workspace-update").click();
  await expect(page.getByTestId("workspace-update")).toBeEnabled();
  await expect(page.getByTestId("workspace-updated")).toBeVisible();
  await expect(page.getByTestId("workspace-live")).toBeVisible();
  await expect(page.getByTestId("workspace-live")).toHaveText("Now");
  await expect(page.locator(".monaco-editor")).toContainText("Latest while waiting");
});

for (const size of [{ width: 1440, height: 900 }]) {
  test(`polished workspace at ${size.width}×${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await starter(page);
    const shot = (name: string) =>
      reviewShot(page, `chromium-${size.width}x${size.height}-${name}`);
    const body = (await page.locator(".shell-body").boundingBox())!;
    const parts = (await page.getByTestId("parts-list").boundingBox())!;
    const area = (await page.locator(".play-area").boundingBox())!;
    expect(area.width).toBeGreaterThan(body.width - parts.width - 10);
    await shot("idle-create");
    await page.getByTestId("part-room:1:picture:1").click();
    const studio = page.getByTestId("picture-studio");
    await expect(studio.getByRole("radiogroup", { name: "Lens", exact: true })).toBeVisible();
    await expect(studio.getByRole("radio", { name: "Visual", exact: true })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const options = (await studio.getByTestId("studio-options-bar").boundingBox())!;
    const lens = (await studio
      .getByRole("radiogroup", { name: "Lens", exact: true })
      .boundingBox())!;
    expect(lens.y).toBeGreaterThanOrEqual(options.y);
    expect(lens.y + lens.height).toBeLessThanOrEqual(options.y + options.height);
    const footer = (await page.getByTestId("workspace-status").boundingBox())!;
    const palette = studio.locator(".workspace-palette");
    // The studio scrolls when the window is short; the palette still clears the shared bar.
    await palette.scrollIntoViewIfNeeded();
    const paletteBox = (await palette.boundingBox())!;
    expect(footer.y + 1).toBeGreaterThanOrEqual(paletteBox.y + paletteBox.height);
    await expect(studio.getByTestId("studio-value-priority")).toBeVisible();
    await expect(studio.getByTestId("studio-value-priority")).toHaveText("None");
    await expect(studio.getByTestId("studio-value-priority")).toBeEnabled();
    await studio.getByTestId("explain-drawing-priority").click();
    await expect(page.getByTestId("explain-pop")).toContainText("drawing tools");
    await page.keyboard.press("Escape");
    await shot("picture");
    await page.getByTestId("part-view:0").click();
    const panel = (await page.locator(".view-studio__panel").boundingBox())!;
    expect(panel.width).toBeGreaterThanOrEqual(240);
    const optionsFit = await page
      .locator(".view-options")
      .evaluate((element) => element.scrollWidth <= element.clientWidth);
    expect(optionsFit).toBe(true);
    const edit = (await page.getByTestId("workspace-editor").boundingBox())!;
    const game = (await page.locator(".play-area").boundingBox())!;
    // Side by side is the default on wide viewports: the editor sits beside the game.
    expect(edit.x).toBeGreaterThanOrEqual(game.x + game.width);
    // The editor is as high as the game and the parts list under it.
    const list = (await page.getByTestId("parts-list").boundingBox())!;
    expect(edit.y).toBeCloseTo(game.y, 0);
    expect(edit.height).toBeCloseTo(game.height + list.height, 0);
    await shot("view");
    await page.getByTestId("part-words").click();
    await expect(
      page.getByTestId("workspace-table-editor").getByRole("columnheader", { name: "Group" }),
    ).toHaveCount(0);
    const ignored = page.locator('[data-word-group="0"]');
    await expect(ignored).toContainText("a");
    const group = page.locator('[data-word-group="100"]');
    await group.hover();
    await group.getByRole("button", { name: "Add word", exact: true }).click();
    const input = group.getByRole("textbox");
    await input.fill("inspect");
    await input.press("Enter");
    await expect(group.getByRole("button", { name: "Remove inspect", exact: true })).toBeVisible();
    await input.press("Backspace");
    await expect(group.getByRole("button", { name: "Remove inspect", exact: true })).toHaveCount(0);
    await workspaceUpdated(page);
    await shot("words");
    await page.getByTestId("part-inventory").click();
    await expect(page.getByRole("button", { name: "Add object", exact: true })).toBeVisible();
    await expect(page.getByText("No objects in the game yet.")).toBeVisible();
    await page.getByTestId("part-view:0").click();
    await page.getByTestId("part-words").click();
    await page.getByTestId("part-room:1:picture:1").click();
    // Tabs persist until closed: every opened part keeps its tab.
    await expect(page.getByTestId("project-tab-picture:1")).toBeVisible();
    await expect(page.getByTestId("project-tab-view:0")).toBeVisible();
    await expect(page.getByTestId("project-tab-words")).toBeVisible();
    await expect(page.getByTestId("project-tab-inventory")).toBeVisible();
    await shot("persistent-tabs");
  });
}

test("parts show keyboard focus and align the VIEW thumbnail with other rows", async ({ page }) => {
  await starter(page);
  const part = page.getByTestId("part-view:0");
  await part.click();
  await expect(page.getByTestId("view-studio")).toBeVisible();
  await part.click();
  await expect(part).toBeFocused();
  await expect.soft(page.getByTestId("parts-list")).toHaveCSS("outline-style", "none");
  const thumbnailWidth = await part
    .locator(".view-thumbnail")
    .evaluate((element) => element.getBoundingClientRect().width);
  expect.soft(thumbnailWidth).toBe(44);
  const gap = await part.evaluate((row) => {
    const thumbnail = row.querySelector(".view-thumbnail")!.getBoundingClientRect();
    const label = row.querySelector("span:not(.view-thumbnail)")!.getBoundingClientRect();
    return label.left - thumbnail.right;
  });
  expect.soft(gap).toBeLessThanOrEqual(10);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(part).toBeFocused();
  await expect(part).toHaveCSS("outline-style", "solid");
});

test("VIEW thumbnails animate only in visible parts and follow reduced motion @webkit-desktop", async ({
  page,
}) => {
  // The rule starts from motion on, so this test opts out of the suite's reduced motion.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const timers = new Set<number>();
    const browser = window as Window;
    const start = browser.setInterval.bind(browser);
    const clear = browser.clearInterval.bind(browser);
    Object.assign(window, { __viewTimers: timers });
    browser.setInterval = (...args: Parameters<Window["setInterval"]>) => {
      const timer = start(...args);
      if (args[1] === 180) timers.add(timer);
      return timer;
    };
    browser.clearInterval = (timer) => {
      timers.delete(timer!);
      clear(timer);
    };
  });
  const active = () =>
    page.evaluate(() => (window as unknown as { __viewTimers: Set<number> }).__viewTimers.size);
  await starter(page);
  const part = page.getByTestId("part-view:0");
  await part.scrollIntoViewIfNeeded();
  await expect.poll(active).toBe(1);
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect.poll(active).toBe(0);
  await page.getByRole("radio", { name: "Create", exact: true }).click();
  await expect.poll(active).toBe(1);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(active).toBe(0);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect.poll(active).toBe(1);
  await page.getByTestId("parts-list").evaluate((list) => {
    list.style.height = "200px";
    list.scrollTop = 0;
  });
  await expect.poll(active).toBe(0);
  await part.scrollIntoViewIfNeeded();
  await expect.poll(active).toBe(1);
});

/** The GPU canvas as the player sees it, sampled at the same game pixel. */
async function renderedColourOf(page: Page): Promise<number[]> {
  const canvas = page.getByTestId("gpu-canvas");
  await expect(canvas).toBeVisible();
  // Decode in the runner: sending the PNG back through CDP competes with game rendering.
  const { width, height, rgba } = decodePng(await canvas.screenshot());
  const offset = (Math.floor(height * 0.8) * width + Math.floor(width / 2)) * 4;
  return [...rgba.subarray(offset, offset + 3)];
}

async function sourceColourOf(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('[data-testid="game-canvas"]')!;
    return [...canvas.getContext("2d")!.getImageData(160, 160, 1, 1).data].slice(0, 3);
  });
}

test.describe(() => {
  // About the GPU stage, so it creates one (e2e/test.ts `gpuStage`).
  test.use({ gpuStage: true });

  test("Create renders crisp while Play retains the CRT preference", async ({ page }) => {
    // Hold the GPU stage until Create runs, so it also arrives after the game starts.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/src/three/AgiStage.ts", async (route) => {
      await gate;
      await route.continue();
    });
    await page.addInitScript(() => {
      localStorage.clear();
      localStorage.setItem("monotio_agi.e2e.isolated", "1");
      localStorage.setItem("monotio_agi.crt", "on");
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await starter(page);
    release();
    // Compare with the game's own picture once it has painted.
    await expect.poll(() => sourceColourOf(page)).not.toEqual([0, 0, 0]);
    const sourceColour = await sourceColourOf(page);
    const renderedColour = () => renderedColourOf(page);
    await expect.poll(renderedColour).toEqual(sourceColour);
    await page.getByTestId("part-room:1:picture:1").click();
    await expect.poll(renderedColour).toEqual(sourceColour);
    await page.getByRole("radio", { name: "Play", exact: true }).click();
    await expect.poll(renderedColour).not.toEqual(sourceColour);
    expect(await page.evaluate(() => localStorage.getItem("monotio_agi.crt"))).toBe("on");
    await page.getByRole("radio", { name: "Create", exact: true }).click();
    await expect.poll(renderedColour).toEqual(sourceColour);
  });
});
