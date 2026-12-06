import { test } from "node:test";
import assert from "node:assert/strict";
import { CHORD_WINDOW_MS, chordDirection, createArrowChords } from "../src/play/arrowChords.ts";
import { ARROW_DIAGONALS_KEY } from "../src/settings/arrowDiagonals.ts";
import { createSwitchSetting, readSwitch } from "../src/settings/switchSetting.ts";

// Player-visible rule: with Settings → Advanced… → Arrow diagonals on (the
// default), two perpendicular arrows pressed together walk the diagonal,
// exactly as the diagonal key does, so pressing the pair again stops the hero.
// Off, each arrow goes to the game the moment it is pressed, as before.

const UP = 1;
const RIGHT = 3;
const DOWN = 5;
const LEFT = 7;

function harness() {
  const sent: number[] = [];
  const timers = new Map<number, () => void>();
  let next = 1;
  const chords = createArrowChords({
    send: (dir) => sent.push(dir),
    schedule: (run, ms) => {
      assert.equal(ms, CHORD_WINDOW_MS);
      const id = next++;
      timers.set(id, run);
      return id;
    },
    cancel: (handle) => timers.delete(handle as number),
  });
  const elapse = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const run of due) run();
  };
  return { chords, sent, elapse, timers };
}

test("each perpendicular pair names its diagonal key; opposite arrows make none", () => {
  assert.equal(chordDirection(UP, RIGHT), 2);
  assert.equal(chordDirection(RIGHT, DOWN), 4);
  assert.equal(chordDirection(DOWN, LEFT), 6);
  assert.equal(chordDirection(LEFT, UP), 8);
  assert.equal(chordDirection(UP, LEFT), 8);
  assert.equal(chordDirection(UP, DOWN), undefined);
  assert.equal(chordDirection(LEFT, RIGHT), undefined);
});

test("Up and Left pressed together send only up-left, and the same pair again sends it again", () => {
  const { chords, sent, elapse } = harness();
  chords.press("ArrowUp", UP, true);
  chords.press("ArrowLeft", LEFT, true);
  elapse();
  assert.deepEqual(sent, [8]);
  assert.equal(chords.release("ArrowUp"), true);
  assert.equal(chords.release("ArrowLeft"), true);
  chords.press("ArrowLeft", LEFT, true);
  chords.press("ArrowUp", UP, true);
  elapse();
  // The game sees the diagonal key twice: walk up-left, then stop.
  assert.deepEqual(sent, [8, 8]);
});

test("a lone arrow reaches the game once the chord window passes", () => {
  const { chords, sent, elapse } = harness();
  chords.press("ArrowRight", RIGHT, true);
  assert.deepEqual(sent, []);
  elapse();
  assert.deepEqual(sent, [RIGHT]);
});

test("a quick tap of one arrow goes out before its release", () => {
  const { chords, sent, timers } = harness();
  chords.press("ArrowDown", DOWN, true);
  assert.equal(chords.release("ArrowDown"), true);
  assert.deepEqual(sent, [DOWN]);
  assert.equal(timers.size, 0);
});

test("an arrow pressed while a perpendicular arrow is held sends the diagonal", () => {
  const { chords, sent, elapse } = harness();
  chords.press("ArrowDown", DOWN, true);
  elapse();
  chords.press("ArrowRight", RIGHT, true);
  assert.deepEqual(sent, [DOWN, 4]);
});

test("opposite arrows stay separate presses", () => {
  const { chords, sent, elapse } = harness();
  chords.press("ArrowUp", UP, true);
  chords.press("ArrowDown", DOWN, true);
  elapse();
  assert.deepEqual(sent, [UP, DOWN]);
});

test("with the setting off (or a menu open) every arrow goes out at once", () => {
  const { chords, sent, timers } = harness();
  chords.press("ArrowUp", UP, false);
  chords.press("ArrowLeft", LEFT, false);
  assert.deepEqual(sent, [UP, LEFT]);
  assert.equal(timers.size, 0);
});

test("diagonal keys and repeats pass straight through", () => {
  const { chords, sent } = harness();
  chords.press("Home", 8, true);
  chords.press("Home", 8, true);
  assert.deepEqual(sent, [8]);
});

test("clearing drops a waiting arrow and reports held keys", () => {
  const { chords, sent, elapse } = harness();
  chords.press("ArrowUp", UP, true);
  assert.equal(chords.clear(), true);
  elapse();
  assert.deepEqual(sent, []);
  assert.equal(chords.clear(), false);
  assert.equal(chords.release("ArrowUp"), false);
});

test("a waiting arrow reaches the game before the next key typed after it", () => {
  const { chords, sent, timers } = harness();
  chords.press("ArrowUp", UP, true);
  chords.flush();
  sent.push(-1); // the typed key
  assert.deepEqual(sent, [UP, -1]);
  assert.equal(timers.size, 0);
  assert.equal(chords.release("ArrowUp"), true);
  assert.deepEqual(sent, [UP, -1]);
});

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

test("Arrow diagonals is on by default, survives a reload when turned off, and reaches a second tab", () => {
  assert.equal(readSwitch(memoryStorage(), ARROW_DIAGONALS_KEY, true), true);
  // The browser suites start with it off; a stored choice still wins.
  assert.equal(readSwitch(memoryStorage(), ARROW_DIAGONALS_KEY, false), false);
  assert.equal(
    readSwitch(memoryStorage({ [ARROW_DIAGONALS_KEY]: "on" }), ARROW_DIAGONALS_KEY, false),
    true,
  );
  const storage = memoryStorage();
  const listeners: ((event: Event) => void)[] = [];
  const events = {
    addEventListener: (_: string, run: (event: Event) => void) => listeners.push(run),
  };
  const first = createSwitchSetting(storage, ARROW_DIAGONALS_KEY, true, events);
  assert.equal(first.enabled.value, true);
  first.setEnabled(false);
  assert.equal(first.enabled.value, false);
  assert.equal(readSwitch(storage, ARROW_DIAGONALS_KEY, true), false);
  assert.equal(createSwitchSetting(storage, ARROW_DIAGONALS_KEY, true).enabled.value, false);

  const shared = memoryStorage({ [ARROW_DIAGONALS_KEY]: "off" });
  const tab = createSwitchSetting(shared, ARROW_DIAGONALS_KEY, true, events);
  assert.equal(tab.enabled.value, false);
  shared.setItem(ARROW_DIAGONALS_KEY, "on");
  for (const run of listeners) run({ key: ARROW_DIAGONALS_KEY } as StorageEvent);
  assert.equal(tab.enabled.value, true);
});
