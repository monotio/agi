import { test } from "node:test";
import assert from "node:assert/strict";
import { TAP_WALK_KEY, tapWalks, type TapWalkMoment } from "../src/settings/tapWalk.ts";
import { createSwitchSetting, readSwitch } from "../src/settings/switchSetting.ts";

// Player-visible rule: Settings → Advanced… → Tap to walk is on by default,
// so during play a tap on the picture of a PC game walks toward it. Turned
// off, the tap is Enter again, as it is on title screens and prompts.

const playing: TapWalkMoment = {
  clickMove: "none",
  inputEnabled: true,
  waitingForKey: false,
  textMode: false,
  keyPrompt: false,
};

test("during play a tap walks with Tap to walk on and is Enter with it off", () => {
  assert.equal(tapWalks(playing, true), true);
  assert.equal(tapWalks(playing, false), false);
});

test("title screens, prompts, text screens and click-to-walk games never tap-walk", () => {
  for (const moment of [
    { ...playing, inputEnabled: false },
    { ...playing, waitingForKey: true },
    { ...playing, textMode: true },
    { ...playing, keyPrompt: true },
    { ...playing, clickMove: "walk" },
  ]) {
    assert.equal(tapWalks(moment, true), false, JSON.stringify(moment));
  }
});

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

test("Tap to walk is on by default, survives a reload when turned off, and reaches a second tab", () => {
  assert.equal(readSwitch(memoryStorage(), TAP_WALK_KEY, true), true);
  const storage = memoryStorage();
  const listeners: ((event: Event) => void)[] = [];
  const events = {
    addEventListener: (_: string, run: (event: Event) => void) => listeners.push(run),
  };
  const first = createSwitchSetting(storage, TAP_WALK_KEY, true, events);
  assert.equal(first.enabled.value, true);
  first.setEnabled(false);
  assert.equal(first.enabled.value, false);
  assert.equal(createSwitchSetting(storage, TAP_WALK_KEY, true).enabled.value, false);

  const shared = memoryStorage({ [TAP_WALK_KEY]: "off" });
  const tab = createSwitchSetting(shared, TAP_WALK_KEY, true, events);
  shared.setItem(TAP_WALK_KEY, "on");
  for (const run of listeners) run({ key: TAP_WALK_KEY } as StorageEvent);
  assert.equal(tab.enabled.value, true);
});
