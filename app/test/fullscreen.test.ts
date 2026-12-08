import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FULLSCREEN_CHANGE_EVENTS,
  createFullscreenController,
  exitFullscreen,
  fullscreenSupported,
  isFullscreen,
  toggleFullscreen,
} from "../src/play/fullscreen.ts";

const element = {} as Element;

test("full screen is offered only where the browser enables it", () => {
  assert.equal(fullscreenSupported({ fullscreenEnabled: true }), true);
  assert.equal(fullscreenSupported({ webkitFullscreenEnabled: true }), true);
  // iPhone Safari: no element full screen, so no button.
  assert.equal(fullscreenSupported({}), false);
  assert.equal(fullscreenSupported({ fullscreenEnabled: false }), false);
});

test("the play area is full screen only when it is the full-screen element", () => {
  assert.equal(isFullscreen({ fullscreenElement: element }, element), true);
  assert.equal(isFullscreen({ webkitFullscreenElement: element }, element), true);
  assert.equal(isFullscreen({ fullscreenElement: null }, element), false);
  assert.equal(isFullscreen({ fullscreenElement: {} as Element }, element), false);
  assert.equal(isFullscreen({ fullscreenElement: element }, null), false);
});

test("toggling requests full screen on the play area, then exits it", async () => {
  const calls: string[] = [];
  const doc: Parameters<typeof toggleFullscreen>[0] = {
    fullscreenElement: null,
    exitFullscreen: async () => {
      calls.push("exit");
    },
  };
  const target = {
    requestFullscreen: async () => {
      calls.push("request");
    },
  };
  await toggleFullscreen(doc, target);
  doc.fullscreenElement = target as unknown as Element;
  await toggleFullscreen(doc, target);
  assert.deepEqual(calls, ["request", "exit"]);
});

test("older Safari uses the webkit-prefixed calls", async () => {
  const calls: string[] = [];
  const doc: Parameters<typeof toggleFullscreen>[0] = {
    webkitFullscreenElement: null,
    webkitExitFullscreen: () => calls.push("webkit exit"),
  };
  const target = { webkitRequestFullscreen: () => calls.push("webkit request") };
  await toggleFullscreen(doc, target);
  doc.webkitFullscreenElement = target as unknown as Element;
  await toggleFullscreen(doc, target);
  assert.deepEqual(calls, ["webkit request", "webkit exit"]);
});

test("a refused request reaches the caller", async () => {
  const refused = new Error("not allowed");
  await assert.rejects(
    toggleFullscreen(
      { fullscreenElement: null },
      { requestFullscreen: () => Promise.reject(refused) },
    ),
    refused,
  );
});

test("exitFullscreen exits only when the target owns full screen, or unconditionally when omitted", async () => {
  const calls: string[] = [];
  const other = {} as Element;
  const doc = {
    fullscreenElement: other as Element | null,
    exitFullscreen: async () => {
      calls.push("exit");
      doc.fullscreenElement = null;
    },
  };
  await exitFullscreen(doc, element);
  assert.equal(calls.length, 0, "never exits another element's full screen");

  doc.fullscreenElement = element;
  await exitFullscreen(doc, element);
  assert.deepEqual(calls, ["exit"]);

  const webkitDoc = {
    webkitFullscreenElement: element as Element | null,
    webkitExitFullscreen: () => {
      calls.push("webkit exit");
      webkitDoc.webkitFullscreenElement = null;
    },
  };
  await exitFullscreen(webkitDoc);
  assert.deepEqual(calls, ["exit", "webkit exit"]);
});

function createFakeDoc(options: { webkit?: boolean } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const calls: string[] = [];
  const doc = {
    ...(options.webkit ? { webkitFullscreenEnabled: true } : { fullscreenEnabled: true }),
    fullscreenElement: null as Element | null,
    webkitFullscreenElement: null as Element | null,
    addEventListener(type: string, listener: () => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: () => void) {
      listeners.get(type)?.delete(listener);
    },
    emit(type: (typeof FULLSCREEN_CHANGE_EVENTS)[number]) {
      for (const listener of listeners.get(type) ?? []) listener();
    },
    listenerCount() {
      let count = 0;
      for (const set of listeners.values()) count += set.size;
      return count;
    },
    exitFullscreen: options.webkit
      ? undefined
      : async () => {
          calls.push("exit");
          doc.fullscreenElement = null;
          doc.emit("fullscreenchange");
        },
    webkitExitFullscreen: options.webkit
      ? () => {
          calls.push("webkit exit");
          doc.webkitFullscreenElement = null;
          doc.emit("webkitfullscreenchange");
        }
      : undefined,
  };
  return { doc, calls };
}

test("controller reconciles standard and webkit change events, external Esc exit, and unmount", async () => {
  for (const webkit of [false, true]) {
    const { doc, calls } = createFakeDoc({ webkit });
    const changes: boolean[] = [];
    let currentTarget: Record<string, unknown> | null = webkit
      ? {
          webkitRequestFullscreen: () => {
            calls.push("webkit request");
            doc.webkitFullscreenElement = currentTarget as unknown as Element;
            doc.emit("webkitfullscreenchange");
          },
        }
      : {
          requestFullscreen: async () => {
            calls.push("request");
            doc.fullscreenElement = currentTarget as unknown as Element;
            doc.emit("fullscreenchange");
          },
        };

    const controller = createFullscreenController({
      doc,
      getTarget: () => currentTarget,
      onChange: (active) => changes.push(active),
    });
    assert.equal(controller.supported, true);
    controller.mount();
    assert.equal(doc.listenerCount(), FULLSCREEN_CHANGE_EVENTS.length);

    await controller.toggle();
    assert.equal(controller.active, true);

    // Simulate browser Esc exit outside our button.
    if (webkit) {
      doc.webkitFullscreenElement = null;
      doc.emit("webkitfullscreenchange");
    } else {
      doc.fullscreenElement = null;
      doc.emit("fullscreenchange");
    }
    assert.equal(controller.active, false);

    // Re-enter, then clear the template ref as Vue unmount does before dispose().
    await controller.toggle();
    assert.equal(controller.active, true);
    currentTarget = null;
    controller.dispose();
    await Promise.resolve();
    assert.equal(controller.active, false);
    assert.equal(doc.listenerCount(), 0);
    assert.deepEqual(changes, [true, false, true, false]);
    assert.deepEqual(
      calls,
      webkit ? ["webkit request", "webkit request", "webkit exit"] : ["request", "request", "exit"],
    );
  }
});

test("controller catches rejected requestFullscreen and exitFullscreen promises without unhandled rejections", async () => {
  const { doc } = createFakeDoc();
  let rejectExit = false;
  doc.exitFullscreen = async () => {
    if (rejectExit) throw new Error("exit refused");
    doc.fullscreenElement = null;
    doc.emit("fullscreenchange");
  };
  let allowEnter = false;
  const target = {
    requestFullscreen: async () => {
      if (!allowEnter) throw new Error("enter refused");
      doc.fullscreenElement = target as unknown as Element;
      doc.emit("fullscreenchange");
    },
  };

  const controller = createFullscreenController({
    doc,
    getTarget: () => target,
  });
  controller.mount();

  // Refused enter resolves cleanly and leaves active false.
  await controller.toggle();
  assert.equal(controller.active, false);

  // Enter succeeds, then exit is refused once; controller still settles cleanly.
  allowEnter = true;
  await controller.toggle();
  assert.equal(controller.active, true);

  rejectExit = true;
  await controller.toggle();
  assert.equal(controller.active, true, "still reflects real fullscreenElement when exit failed");

  rejectExit = false;
  await controller.exit();
  assert.equal(controller.active, false);
  controller.dispose();
});

test("controller exits immediately when an in-flight requestFullscreen settles after leaving play", async () => {
  const { doc, calls } = createFakeDoc();
  let resolveEnter!: () => void;
  let allowed = true;
  const changes: boolean[] = [];
  const target = {
    requestFullscreen: () =>
      new Promise<void>((resolve) => {
        calls.push("request");
        resolveEnter = () => {
          doc.fullscreenElement = target as unknown as Element;
          doc.emit("fullscreenchange");
          resolve();
        };
      }),
  };

  const controller = createFullscreenController({
    doc,
    getTarget: () => target,
    isAllowed: () => allowed,
    onChange: (active) => changes.push(active),
  });
  controller.mount();

  const entering = controller.toggle();
  assert.equal(controller.active, false);
  assert.deepEqual(calls, ["request"]);

  // Player leaves the running game while requestFullscreen() is still pending.
  allowed = false;
  await controller.reconcile();
  assert.equal(controller.active, false);

  // Browser finally grants fullscreen; controller immediately exits without flashing active.
  resolveEnter();
  await entering;
  assert.equal(doc.fullscreenElement, null);
  assert.equal(controller.active, false);
  assert.deepEqual(calls, ["request", "exit"]);
  assert.deepEqual(changes, []);
  controller.dispose();
});

test("prefixed Safari delayed transitions coalesce duplicate enter and exit requests and settle on webkitfullscreenerror", async () => {
  const { doc, calls } = createFakeDoc({ webkit: true });
  doc.webkitExitFullscreen = () => {
    calls.push("webkit exit");
  };
  const target = {
    webkitRequestFullscreen: () => {
      calls.push("webkit request");
    },
  };

  const controller = createFullscreenController({
    doc,
    getTarget: () => target,
  });
  controller.mount();

  // Two clicks across separate event turns before webkitfullscreenchange arrives issue one request.
  const firstEnter = controller.toggle();
  await Promise.resolve();
  const secondEnter = controller.toggle();
  assert.deepEqual(calls, ["webkit request"]);
  assert.equal(controller.active, false);

  doc.webkitFullscreenElement = target as unknown as Element;
  doc.emit("webkitfullscreenchange");
  await Promise.all([firstEnter, secondEnter]);
  assert.equal(controller.active, true);

  // Two exit clicks across separate event turns before webkitfullscreenchange arrives issue one exit.
  const firstExit = controller.toggle();
  await Promise.resolve();
  const secondExit = controller.toggle();
  assert.deepEqual(calls, ["webkit request", "webkit exit"]);

  doc.webkitFullscreenElement = null;
  doc.emit("webkitfullscreenchange");
  await Promise.all([firstExit, secondExit]);
  assert.equal(controller.active, false);

  // A refused prefixed entry emits webkitfullscreenerror; pending state clears so retry works.
  const refusedEnter = controller.toggle();
  assert.deepEqual(calls, ["webkit request", "webkit exit", "webkit request"]);
  (doc as unknown as { emit(type: string): void }).emit("webkitfullscreenerror");
  await refusedEnter;
  assert.equal(controller.active, false);

  const retryEnter = controller.toggle();
  assert.deepEqual(calls, ["webkit request", "webkit exit", "webkit request", "webkit request"]);
  doc.webkitFullscreenElement = target as unknown as Element;
  doc.emit("webkitfullscreenchange");
  await retryEnter;
  assert.equal(controller.active, true);
  controller.dispose();
});

test("prefixed Safari pending entry exits via one-shot cleanup if disallowed or disposed before late grant", async () => {
  for (const mode of ["disallow", "dispose", "dispose-error"] as const) {
    const { doc, calls } = createFakeDoc({ webkit: true });
    let allowed = true;
    doc.webkitExitFullscreen = () => {
      calls.push("webkit exit");
      doc.webkitFullscreenElement = null;
    };
    let currentTarget: Record<string, unknown> | null = {
      webkitRequestFullscreen: () => {
        calls.push("webkit request");
      },
    };
    const grantedElement = currentTarget as unknown as Element;

    const controller = createFullscreenController({
      doc,
      getTarget: () => currentTarget,
      isAllowed: () => allowed,
    });
    controller.mount();

    const entering = controller.toggle();
    assert.deepEqual(calls, ["webkit request"]);

    if (mode === "disallow") {
      allowed = false;
      await controller.reconcile();
      doc.webkitFullscreenElement = grantedElement;
      doc.emit("webkitfullscreenchange");
      await entering;
      assert.deepEqual(calls, ["webkit request", "webkit exit"]);
      assert.equal(controller.active, false);
      controller.dispose();
      assert.equal(doc.listenerCount(), 0);
    } else if (mode === "dispose") {
      currentTarget = null;
      controller.dispose();
      assert.equal(doc.listenerCount() > 0, true, "keeps one-shot cleanup listener for late grant");
      doc.webkitFullscreenElement = grantedElement;
      doc.emit("webkitfullscreenchange");
      await entering;
      assert.deepEqual(calls, ["webkit request", "webkit exit"]);
      assert.equal(doc.webkitFullscreenElement, null);
      assert.equal(controller.active, false);
      assert.equal(doc.listenerCount(), 0, "one-shot cleanup listener removes itself");
    } else {
      currentTarget = null;
      controller.dispose();
      (doc as unknown as { emit(type: string): void }).emit("webkitfullscreenerror");
      await entering;
      assert.deepEqual(calls, ["webkit request"]);
      assert.equal(doc.listenerCount(), 0, "one-shot cleanup listener removes itself on error");
    }
  }
});
