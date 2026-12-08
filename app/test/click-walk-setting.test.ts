import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CLICK_WALK_KEY,
  pcClickWalks,
  useClickWalk,
  type ClickWalkMoment,
} from "../src/settings/clickWalk.ts";
import { createSwitchSetting, readSwitch } from "../src/settings/switchSetting.ts";

// Player-visible rule (README, "Click to walk"): Settings → Advanced… → Click
// to walk is on for players, so during play a click or tap on the picture of a
// PC game walks the hero to that spot. Turned off, a tap is Enter again and a
// mouse click only focuses the game, as on the original PC interpreters.

const playing: ClickWalkMoment = {
  clickMove: "none",
  pcClickWalkReady: true,
  modalOpen: false,
  inputEnabled: true,
  waitingForKey: false,
  textMode: false,
  keyPrompt: false,
};

test("during play a PC click walks with Click to walk on and is left alone with it off", () => {
  assert.equal(pcClickWalks(playing, true), true);
  assert.equal(pcClickWalks(playing, false), false);
});

test("windows, title screens, erased-ego accept.input screens, prompts, text screens and Amiga/IIgs games never take this path", () => {
  for (const moment of [
    { ...playing, pcClickWalkReady: false },
    { ...playing, modalOpen: true },
    { ...playing, inputEnabled: false },
    { ...playing, waitingForKey: true },
    { ...playing, textMode: true },
    { ...playing, keyPrompt: true },
    { ...playing, clickMove: "amiga" },
  ]) {
    assert.equal(pcClickWalks(moment, true), false, JSON.stringify(moment));
  }
});

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

test("Click to walk survives a reload when turned off and reaches a second tab", () => {
  assert.equal(readSwitch(memoryStorage(), CLICK_WALK_KEY, true), true);
  const storage = memoryStorage();
  const listeners: ((event: Event) => void)[] = [];
  const events = {
    addEventListener: (_: string, run: (event: Event) => void) => listeners.push(run),
  };
  const first = createSwitchSetting(storage, CLICK_WALK_KEY, true, events);
  assert.equal(first.enabled.value, true);
  first.setEnabled(false);
  assert.equal(first.enabled.value, false);
  assert.equal(createSwitchSetting(storage, CLICK_WALK_KEY, true).enabled.value, false);

  const shared = memoryStorage({ [CLICK_WALK_KEY]: "off" });
  const tab = createSwitchSetting(shared, CLICK_WALK_KEY, true, events);
  shared.setItem(CLICK_WALK_KEY, "on");
  for (const run of listeners) run({ key: CLICK_WALK_KEY } as StorageEvent);
  assert.equal(tab.enabled.value, true);

  // Storage clear (key === null) resets back to defaultOn; unrelated keys are ignored.
  const cleared = memoryStorage({ [CLICK_WALK_KEY]: "off" });
  const clearedListeners: ((event: Event) => void)[] = [];
  const clearedTab = createSwitchSetting(cleared, CLICK_WALK_KEY, true, {
    addEventListener: (_: string, run: (event: Event) => void) => clearedListeners.push(run),
  });
  assert.equal(clearedTab.enabled.value, false);
  for (const run of clearedListeners) run({ key: "unrelated.key" } as StorageEvent);
  assert.equal(clearedTab.enabled.value, false);
  cleared.setItem(CLICK_WALK_KEY, "");
  for (const run of clearedListeners) run({ key: null } as StorageEvent);
  assert.equal(clearedTab.enabled.value, true);
});

test("useClickWalk and switch helpers keep working when localStorage is missing or throws", (t) => {
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (originalDescriptor) Object.defineProperty(globalThis, "localStorage", originalDescriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: storage disabled");
    },
  });

  assert.equal(readSwitch(undefined, CLICK_WALK_KEY, true), true);
  assert.equal(readSwitch(undefined, CLICK_WALK_KEY, false), false);

  const fallback = createSwitchSetting(undefined, CLICK_WALK_KEY, true);
  assert.equal(fallback.enabled.value, true);
  fallback.setEnabled(false);
  assert.equal(fallback.enabled.value, false);

  const throwingMethods = {
    getItem(): string | null {
      throw new Error("SecurityError");
    },
    setItem(): void {
      throw new Error("QuotaExceededError");
    },
  };
  const quotaSafe = createSwitchSetting(throwingMethods, CLICK_WALK_KEY, true);
  assert.equal(quotaSafe.enabled.value, true);
  quotaSafe.setEnabled(false);
  assert.equal(quotaSafe.enabled.value, false);

  const singleton = useClickWalk();
  assert.equal(singleton.enabled.value, true);
  singleton.setEnabled(false);
  assert.equal(singleton.enabled.value, false);
  singleton.setEnabled(true);
  assert.equal(singleton.enabled.value, true);
});
