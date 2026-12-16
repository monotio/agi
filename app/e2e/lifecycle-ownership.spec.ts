import type { Page } from "@playwright/test";
import { createContainer } from "../../src/container/container.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { testProjectId } from "../test/identity.ts";
import { cacheGame, enterCreateMode, isolateStorage, waitForCycles } from "./engineProbe.ts";
import { expect, test } from "./test.ts";
import type { mountLifecycleApp } from "./fixtures/lifecycleHost.ts";

const id = testProjectId("lifecycle-ownership");

async function preparePage(page: Page) {
  await isolateStorage(page);
  // Let the test seed storage and install browser boundary probes before mounting App.vue.
  await page.route(/\/src\/main\.ts(?:\?.*)?$/, (route) =>
    route.fulfill({ contentType: "text/javascript", body: "" }),
  );
  await page.goto("/");
  const documents = {
    "logic:0": "accept.input(); return;",
    "logic:1": 'print("Read the lamp."); return;',
  };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  await cacheGame(page, {
    projectId: id,
    title: "Lifecycle ownership",
    files: Object.fromEntries(compiled.files()),
    workspace: writeProjectWorkspace(documents),
    words: [],
    authoringConventions: { version: 1 },
  });
}

async function mountPlaying(page: Page) {
  await page.evaluate(async (id) => {
    history.replaceState(null, "", `#play/${id}`);
    const fixture = "/e2e/fixtures/lifecycleHost.ts";
    (window as LifecycleWindow).lifecycleApp = (await import(fixture)).mountLifecycleApp(
      (window as LifecycleWindow).playInput
        ? (engine: LifecycleWindow["lifecycleApp"]["engine"]) => {
            const sendDirection = engine.sendDirection;
            engine.sendDirection = (direction, sessionId) => {
              (window as LifecycleWindow).playInput.directions.push(direction);
              sendDirection(direction, sessionId);
            };
          }
        : undefined,
    );
  }, id);
  await expect(page.locator(".play-area")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__AGI_STATE__?.inputReady)).toBe(true);
}

test("Edit in Create waits for mode entry and a superseded request cannot read the project", async ({
  page,
}) => {
  await preparePage(page);
  await mountPlaying(page);
  await waitForCycles(page, 2);
  await page.evaluate(async (id) => {
    const { serializeWrite } = await import("/src/project/gameStorage.ts");
    const { engine, shell } = (window as LifecycleWindow).lifecycleApp;
    const original = engine.setProjectMode;
    const get = IDBObjectStore.prototype.get;
    let reads = 0;
    IDBObjectStore.prototype.get = function (key) {
      if (key === id) reads++;
      return get.call(this, key);
    };

    let entries = 0;
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const finished = gates.map(() => Promise.withResolvers<void>());
    const entered = gates.map(() => Promise.withResolvers<void>());
    engine.setProjectMode = async (mode, restart) => {
      if (mode !== "create") return original(mode, restart);
      const index = entries++;
      if (index >= gates.length) return original(mode, restart);
      entered[index]!.resolve();
      await gates[index]!.promise;
      const result = await original(mode, restart);
      // The consuming caller continues in a subsequent microtask.
      queueMicrotask(() => queueMicrotask(finished[index]!.resolve));
      return result;
    };

    const probe = {
      reads: () => reads,
      request: () => shell.openLogicProject(id),
      entered: (index: number) => entered[index]!.promise,
      release: async (index: number) => {
        gates[index]!.resolve();
        await finished[index]!.promise;
        await serializeWrite(id, async () => {});
      },
      reset: () => {
        engine.setProjectMode = original;
        IDBObjectStore.prototype.get = get;
      },
    };
    (window as LifecycleWindow).logicOpening = probe;
  }, id);
  await page.evaluate(async () => {
    const opening = (window as LifecycleWindow).logicOpening;
    opening.request();
    await opening.entered(0);
  });
  expect(await page.evaluate(() => (window as LifecycleWindow).logicOpening.reads())).toBe(0);
  await page.evaluate(async () => {
    const opening = (window as LifecycleWindow).logicOpening;
    opening.request();
    await opening.entered(1);
    await opening.release(1);
  });
  await expect(page.getByTestId("workspace-logic-editor").filter({ visible: true })).toBeVisible();
  const reads = await page.evaluate(() => (window as LifecycleWindow).logicOpening.reads());
  expect(reads).toBeGreaterThan(0);
  expect(
    await page.evaluate(async () => {
      const opening = (window as LifecycleWindow).logicOpening;
      await opening.release(0);
      const reads = opening.reads();
      opening.reset();
      return reads;
    }),
  ).toBe(reads);
});

type LifecycleWindow = typeof window & {
  lifecycleApp: ReturnType<typeof mountLifecycleApp>;
  logicOpening: {
    reads(): number;
    request(): void;
    entered(index: number): Promise<void>;
    release(index: number): Promise<void>;
    reset(): void;
  };
  playInput: {
    pad: Gamepad | null;
    directions: number[];
    joystick: unknown[];
    polls: Set<number>;
    listeners: Map<string, Set<EventListenerOrEventListenerObject>>;
  };
};

test("unmounting during startup reconciliation never starts the hosted catalog", async ({
  page,
}) => {
  await preparePage(page);
  let catalogRequests = 0;
  await page.route("**/catalog.json", (route) => {
    catalogRequests++;
    return route.fulfill({ json: { format: "monotio.agi.catalog", version: 1, games: [] } });
  });
  const retiredRequests = await page.evaluate(async (id) => {
    const storage = await import("/src/project/gameStorage.ts");
    const fixture = "/e2e/fixtures/lifecycleHost.ts";
    const { mountLifecycleApp } = await import(fixture);
    const fetch = window.fetch;
    let catalogReads = 0;
    window.fetch = (input, options) => {
      if (String(input).endsWith("/catalog.json")) catalogReads++;
      return fetch(input, options);
    };
    const getAllKeys = IDBObjectStore.prototype.getAllKeys;
    const indexing = Promise.withResolvers<void>();
    const reviewed = Promise.withResolvers<void>();
    let lists = 0;
    IDBObjectStore.prototype.getAllKeys = function (...args) {
      const completed = [indexing, reviewed][lists++];
      if (completed) {
        this.transaction.addEventListener("complete", () => completed.resolve(), { once: true });
      }
      return getAllKeys.apply(this, args);
    };
    const held = Promise.withResolvers<void>();
    const gate = storage.serializeWrite(id, () => held.promise);
    try {
      const first = mountLifecycleApp();
      await indexing.promise;
      first.unmount();
      held.resolve();
      await gate;
      await reviewed.promise;
      // A following read lets the old mount finish processing its results.
      await storage.listUnsupportedStoredProjects();
      return catalogReads;
    } finally {
      held.resolve();
      IDBObjectStore.prototype.getAllKeys = getAllKeys;
      window.fetch = fetch;
    }
  }, id);
  expect(retiredRequests).toBe(0);
  await page.evaluate(async () => {
    const fixture = "/e2e/fixtures/lifecycleHost.ts";
    (window as LifecycleWindow).lifecycleApp = (await import(fixture)).mountLifecycleApp();
  });
  await expect.poll(() => catalogRequests).toBe(1);
  await expect(page.getByTestId("game-actions-lifecycle-ownership")).toBeVisible();
  expect(catalogRequests).toBe(1);
});

async function probePlayInput(page: Page) {
  await page.evaluate(() => {
    const input: LifecycleWindow["playInput"] = {
      pad: null,
      directions: [],
      joystick: [],
      polls: new Set(),
      listeners: new Map(),
    };
    (window as LifecycleWindow).playInput = input;
    Object.defineProperty(navigator, "getGamepads", { value: () => [input.pad] });
    const browser: Window = window;
    const set = browser.setInterval.bind(browser);
    const clear = browser.clearInterval.bind(browser);
    browser.setInterval = (callback, delay, ...args) => {
      const timer = set(callback, delay, ...args);
      if (delay === 1000 / 60) input.polls.add(timer);
      return timer;
    };
    browser.clearInterval = (timer) => {
      if (timer !== undefined) input.polls.delete(timer);
      clear(timer);
    };
    const send = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, transfer) {
      if (message.type === "joystick") input.joystick.push(message.sample);
      if (transfer) send.call(this, message, transfer as StructuredSerializeOptions);
      else send.call(this, message);
    };
    const add = EventTarget.prototype.addEventListener;
    const remove = EventTarget.prototype.removeEventListener;
    function listeners(target: EventTarget, name: string) {
      const tracked =
        (target === document && ["focusin", "focusout"].includes(name)) ||
        (target === window && ["gamepadconnected", "gamepaddisconnected"].includes(name));
      if (!tracked) return;
      if (!input.listeners.has(name)) input.listeners.set(name, new Set());
      return input.listeners.get(name);
    }
    EventTarget.prototype.addEventListener = function (name, listener, options) {
      if (listener) listeners(this, name)?.add(listener);
      add.call(this, name, listener, options);
    };
    EventTarget.prototype.removeEventListener = function (name, listener, options) {
      if (listener) listeners(this, name)?.delete(listener);
      remove.call(this, name, listener, options);
    };
  });
}

test("Play owns one connected gamepad poll and retires its handlers with the screen @webkit-desktop", async ({
  page,
}) => {
  await preparePage(page);
  await probePlayInput(page);
  await mountPlaying(page);
  const pollCount = () => page.evaluate(() => (window as LifecycleWindow).playInput.polls.size);
  expect(await pollCount()).toBe(0);
  await page.evaluate(() => {
    const input = (window as LifecycleWindow).playInput;
    input.pad = { connected: true, axes: [1, 0], buttons: [] } as unknown as Gamepad;
    window.dispatchEvent(new Event("gamepadconnected"));
    window.dispatchEvent(new Event("gamepadconnected"));
  });
  expect(await pollCount()).toBe(1);
  await expect
    .poll(() => page.evaluate(() => (window as LifecycleWindow).playInput.joystick.at(-1)))
    .toMatchObject({ x: 1 });
  expect(
    await page.evaluate(() => {
      const input = (window as LifecycleWindow).playInput;
      input.pad = null;
      window.dispatchEvent(new Event("gamepaddisconnected"));
      return input.joystick.at(-1);
    }),
  ).toBeNull();
  expect(await pollCount()).toBe(0);
  await page.evaluate(() => {
    const input = (window as LifecycleWindow).playInput;
    input.pad = { connected: true, axes: [1, 0], buttons: [] } as unknown as Gamepad;
    window.dispatchEvent(new Event("gamepadconnected"));
  });
  const result = await page.evaluate(() => {
    const { shell, unmount } = (window as LifecycleWindow).lifecycleApp;
    const focus = shell.focusGameInput;
    const fill = shell.fillGameInput;
    unmount();
    const input = (window as LifecycleWindow).playInput;
    return {
      polls: input.polls.size,
      gamepadListeners:
        (input.listeners.get("gamepadconnected")?.size ?? 0) +
        (input.listeners.get("gamepaddisconnected")?.size ?? 0),
      releasedFocus: shell.focusGameInput !== focus,
      releasedFill: shell.fillGameInput !== fill,
      retiredGame: !window.__AGI_STATE__ && !window.__AGI_PROJECT__ && !window.__AGI_FRAME__,
    };
  });
  expect(result).toEqual({
    polls: 0,
    gamepadListeners: 0,
    releasedFocus: true,
    releasedFill: true,
    retiredGame: true,
  });

  await mountPlaying(page);
  expect(
    await page.evaluate(() => {
      const { shell, unmount } = (window as LifecycleWindow).lifecycleApp;
      const successor = () => {};
      shell.focusGameInput = successor;
      shell.fillGameInput = successor;
      unmount();
      return shell.focusGameInput === successor && shell.fillGameInput === successor;
    }),
  ).toBe(true);
  await mountPlaying(page);
  await waitForCycles(page, 2);
});

test("touch walking releases once on blur, hide, Create entry and unmount @phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await preparePage(page);
  await probePlayInput(page);
  await page.evaluate(() => localStorage.setItem("monotio_agi.touchControls", "on"));
  await mountPlaying(page);
  const east = page.getByRole("button", { name: "Walk east", exact: true });
  const directions = () =>
    page.evaluate(() => (window as LifecycleWindow).playInput.directions.splice(0));
  const press = async () => {
    await directions();
    await east.dispatchEvent("pointerdown", { pointerId: 1, pointerType: "touch", button: 0 });
    expect(await directions()).toEqual([3]);
  };
  const release = () => east.dispatchEvent("pointerup", { pointerId: 1, pointerType: "touch" });
  await press();
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("blur"));
  });
  await release();
  expect(await directions()).toEqual([0]);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  expect(await directions()).toEqual([]);

  await press();
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await release();
  expect(await directions()).toEqual([0]);

  await press();
  const focusBefore = await page.evaluate(() => {
    const { listeners } = (window as LifecycleWindow).playInput;
    const inward = listeners.get("focusin") ?? new Set();
    const outward = listeners.get("focusout") ?? new Set();
    return [...inward].filter((listener) => outward.has(listener)).length;
  });
  await enterCreateMode(page);
  expect(await directions()).toEqual([0]);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const { listeners } = (window as LifecycleWindow).playInput;
        const inward = listeners.get("focusin") ?? new Set();
        const outward = listeners.get("focusout") ?? new Set();
        return [...inward].filter((listener) => outward.has(listener)).length;
      }),
    )
    .toBe(focusBefore + 1);

  // Return to Play for a fresh held press, then dispose both mounted components.
  await page.getByRole("radio", { name: "Play", exact: true }).click();
  await expect(page).toHaveURL(/#play\//);
  await expect(east).toBeVisible();
  await release();
  await press();
  await page.evaluate(() => (window as LifecycleWindow).lifecycleApp.unmount());
  expect(await directions()).toEqual([0]);
  expect(
    await page.evaluate(() => {
      const { listeners } = (window as LifecycleWindow).playInput;
      return [listeners.get("focusin")?.size ?? 0, listeners.get("focusout")?.size ?? 0];
    }),
  ).toEqual([0, 0]);
  await mountPlaying(page);
  await waitForCycles(page, 2);
});
