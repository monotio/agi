import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHORD_WINDOW_MS,
  createMovementDriver,
  type MovementKeyEvent,
} from "../src/play/movementChordMachine.ts";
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

function key(keyValue: string, overrides: Partial<MovementKeyEvent> = {}): MovementKeyEvent {
  return {
    key: keyValue,
    code: keyValue,
    location: 0,
    repeat: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    ...overrides,
  };
}

function harness(
  options: {
    holdToMove?: boolean;
    diagonals?: boolean;
    modalOpen?: boolean;
    runActive?: boolean;
  } = {},
) {
  const sent: number[] = [];
  const timers = new Map<number, { delayMs: number; run: () => void }>();
  let next = 1;
  let holdToMove = options.holdToMove ?? false;
  let diagonals = options.diagonals ?? true;
  let modalOpen = options.modalOpen ?? false;
  let runActive = options.runActive ?? true;
  let cycle = 1;

  const driver = createMovementDriver({
    isRunActive: () => runActive,
    isRunning: () => runActive,
    isHoldToMove: () => holdToMove,
    chordWindowMs: () => (diagonals && !modalOpen ? CHORD_WINDOW_MS : 0),
    getCycle: () => cycle,
    sendDirection: (dir) => sent.push(dir),
    setTimer: (run, delayMs) => {
      const id = next++;
      timers.set(id, { delayMs, run });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle);
    },
  });

  const elapse = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const entry of due) entry.run();
  };

  return {
    driver,
    sent,
    timers,
    elapse,
    setDiagonals: (value: boolean) => {
      diagonals = value;
    },
    setModalOpen: (value: boolean) => {
      modalOpen = value;
    },
    setHoldToMove: (value: boolean) => {
      holdToMove = value;
    },
    setRunActive: (value: boolean) => {
      runActive = value;
      driver.syncRunActive(value);
    },
    advanceCycle: () => {
      cycle += 1;
      driver.notifyCycle(cycle);
    },
  };
}

test("each perpendicular physical arrow pair walks its diagonal", () => {
  for (const [first, second, expected] of [
    ["ArrowUp", "ArrowRight", 2],
    ["ArrowRight", "ArrowDown", 4],
    ["ArrowDown", "ArrowLeft", 6],
    ["ArrowLeft", "ArrowUp", 8],
    ["ArrowUp", "ArrowLeft", 8],
  ] as const) {
    const { driver, sent, elapse } = harness();
    assert.equal(driver.keyDown(key(first)), true);
    assert.equal(driver.keyDown(key(second)), true);
    elapse();
    assert.deepEqual(sent, [expected]);
  }
});

test("Up and Left pressed together send only up-left, and the same pair again sends it again", () => {
  const { driver, sent, elapse } = harness({ holdToMove: false });
  driver.keyDown(key("ArrowUp"));
  driver.keyDown(key("ArrowLeft"));
  elapse();
  assert.deepEqual(sent, [8]);
  assert.equal(driver.keyUp(key("ArrowUp")), true);
  assert.equal(driver.keyUp(key("ArrowLeft")), true);
  driver.keyDown(key("ArrowLeft"));
  driver.keyDown(key("ArrowUp"));
  elapse();
  // The game sees the diagonal key twice: walk up-left, then stop.
  assert.deepEqual(sent, [8, 8]);
});

test("a lone arrow reaches the game once the chord window passes", () => {
  const { driver, sent, timers, elapse } = harness();
  driver.keyDown(key("ArrowRight"));
  assert.deepEqual(sent, []);
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0]!.delayMs, CHORD_WINDOW_MS);
  elapse();
  assert.deepEqual(sent, [RIGHT]);
});

test("a quick tap of one arrow goes out before its release in both movement modes", () => {
  const toggle = harness({ holdToMove: false });
  toggle.driver.keyDown(key("ArrowDown"));
  assert.equal(toggle.driver.keyUp(key("ArrowDown")), true);
  assert.deepEqual(toggle.sent, [DOWN]);
  assert.equal(toggle.timers.size, 0);

  const hold = harness({ holdToMove: true });
  hold.driver.keyDown(key("ArrowDown"));
  assert.equal(hold.driver.keyUp(key("ArrowDown")), true);
  assert.deepEqual(hold.sent, [DOWN]);
  // In hold.key mode, release waits for at least one engine cycle.
  hold.advanceCycle();
  assert.deepEqual(hold.sent, [DOWN, 0]);
  assert.equal(hold.timers.size, 0);
});

test("an arrow pressed while a perpendicular arrow is held sends the diagonal and hold.key restores on release", () => {
  const toggle = harness({ holdToMove: false });
  toggle.driver.keyDown(key("ArrowDown"));
  toggle.elapse();
  toggle.driver.keyDown(key("ArrowRight"));
  assert.deepEqual(toggle.sent, [DOWN, 4]);

  const hold = harness({ holdToMove: true });
  hold.driver.keyDown(key("ArrowUp"));
  hold.elapse();
  hold.driver.keyDown(key("ArrowRight"));
  assert.deepEqual(hold.sent, [UP, 2]);
  hold.driver.keyUp(key("ArrowRight"));
  assert.deepEqual(hold.sent, [UP, 2, UP]);
  hold.driver.keyUp(key("ArrowUp"));
  assert.deepEqual(hold.sent, [UP, 2, UP, 0]);
});

test("opposite arrows stay separate presses in toggle mode", () => {
  const { driver, sent, elapse } = harness({ holdToMove: false });
  driver.keyDown(key("ArrowUp"));
  driver.keyDown(key("ArrowDown"));
  elapse();
  assert.deepEqual(sent, [UP, DOWN]);
});

test("with the setting off or a modal open every arrow goes out at once", () => {
  const disabled = harness({ diagonals: false });
  disabled.driver.keyDown(key("ArrowUp"));
  disabled.driver.keyDown(key("ArrowLeft"));
  assert.deepEqual(disabled.sent, [UP, LEFT]);
  assert.equal(disabled.timers.size, 0);

  const modal = harness({ diagonals: true, modalOpen: true });
  modal.driver.keyDown(key("ArrowUp"));
  modal.driver.keyDown(key("ArrowLeft"));
  assert.deepEqual(modal.sent, [UP, LEFT]);
  assert.equal(modal.timers.size, 0);
});

test("diagonal keys, numpad keys and repeats pass straight through", () => {
  const { driver, sent, timers } = harness();
  driver.keyDown(key("Home"));
  driver.keyDown(key("Home", { repeat: true }));
  driver.keyDown(key("9", { code: "Numpad9", location: 3 }));
  assert.deepEqual(sent, [8, 2]);
  assert.equal(timers.size, 0);
});

test("losing ownership drops a waiting arrow without sending it", () => {
  const { driver, sent, elapse } = harness({ holdToMove: true });
  driver.keyDown(key("ArrowUp"));
  driver.loseOwnership();
  elapse();
  assert.deepEqual(sent, []);
  assert.equal(driver.keyUp(key("ArrowUp")), false);
});

test("a waiting arrow reaches the game before the next key typed after it", () => {
  const { driver, sent, timers } = harness({ holdToMove: false });
  driver.keyDown(key("ArrowUp"));
  driver.flushPending();
  sent.push(-1); // the typed key
  assert.deepEqual(sent, [UP, -1]);
  assert.equal(timers.size, 0);
  assert.equal(driver.keyUp(key("ArrowUp")), true);
  assert.deepEqual(sent, [UP, -1]);
});

test("flushPending respects run ownership and never flushes into an inactive run", () => {
  const { driver, sent, timers, setRunActive } = harness({ holdToMove: false });
  driver.keyDown(key("ArrowUp"));
  assert.equal(timers.size, 1);
  setRunActive(false);
  driver.flushPending();
  assert.deepEqual(sent, []);
  assert.equal(timers.size, 0);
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
