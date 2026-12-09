import { test } from "node:test";
import assert from "node:assert/strict";
import { buildView } from "../../src/view/view.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";
import {
  CHORD_WINDOW_MS,
  QUICK_TAP_RELEASE_MS,
  createMovementChordState,
  createMovementDriver,
  movementChordTimeout,
  movementEngineCycle,
  movementFlushPending,
  movementKeyDown,
  movementKeyUp,
  movementLoseOwnership,
  movementTapReleaseTimeout,
  type MovementContext,
  type MovementKeyEvent,
} from "../src/play/movementChordMachine.ts";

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

function ctx(overrides: Partial<MovementContext> = {}): MovementContext {
  return {
    holdToMove: true,
    runId: 1,
    chordWindowMs: 0,
    ...overrides,
  };
}

test("holdToMove multi-key overlap: Up + Right then releasing Right restores Up, releasing Up stops", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  // Hold Up -> direction 1
  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Hold Right while Up is held -> direction 3 (immediate default, no diagonals)
  res = movementKeyDown(state, key("ArrowRight"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 3, runId: 1 }]);
  state = res.state;

  // Release Right -> restores Up (1) instead of sending stop (0)
  res = movementKeyUp(state, key("ArrowRight"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Release Up (last held key) -> sends release (stop)
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
  state = res.state;

  // Releasing an unheld key is ignored
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.equal(res.handled, false);
  assert.deepEqual(res.effects, []);
});

test("holdToMove releasing an inactive overlapping key does not emit redundant direction or stop", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  state = movementKeyDown(state, key("ArrowUp"), c).state;
  state = movementKeyDown(state, key("ArrowRight"), c).state;

  // Release Up while Right is still the active direction -> no redundant send
  const res = movementKeyUp(state, key("ArrowUp"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Release Right -> stop
  const stop = movementKeyUp(state, key("ArrowRight"), c);
  assert.equal(stop.handled, true);
  assert.deepEqual(stop.effects, [{ type: "release", runId: 1 }]);
});

test("opposite arrows cancel their axis cleanly in holdToMove and restore on release", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  // Left -> 7
  let res = movementKeyDown(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 7, runId: 1 }]);
  state = res.state;

  // Left + Right -> horizontal axis cancels to stop (release)
  res = movementKeyDown(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
  state = res.state;

  // Release Right -> restores Left (7)
  res = movementKeyUp(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 7, runId: 1 }]);
  state = res.state;

  // Release Left -> stop
  res = movementKeyUp(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
});

test("opposite horizontal arrows with a vertical arrow keep the vertical heading", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true, chordWindowMs: 40 });

  // Up -> pending 1
  state = movementKeyDown(state, key("ArrowUp"), c).state;
  // Up + Left -> immediate NW (8)
  let res = movementKeyDown(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 8, runId: 1 },
  ]);
  state = res.state;

  // Up + Left + Right -> horizontal cancels, keeps Up (1)
  res = movementKeyDown(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Release Right -> restores NW (8)
  res = movementKeyUp(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 8, runId: 1 }]);
  state = res.state;

  // Release Left -> restores Up (1)
  res = movementKeyUp(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Release Up -> stop
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
});

test("toggle mode dispatches on press and preserves heading on release without stopping or toggling off", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: false, chordWindowMs: 0 });

  let res = movementKeyDown(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 3, runId: 1 }]);
  state = res.state;

  // Repeat suppression while held
  res = movementKeyDown(state, key("ArrowRight", { repeat: true }), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Non-repeat duplicate keydown while physically held is also suppressed
  res = movementKeyDown(state, key("ArrowRight", { repeat: false }), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Release does not emit release or direction in toggle mode
  res = movementKeyUp(state, key("ArrowRight"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // A second deliberate press dispatches direction 3 again (toggle off in AGI)
  res = movementKeyDown(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 3, runId: 1 }]);
});

test("chordWindowMs delays single physical arrow and combines perpendicular arrows into diagonals", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: false, chordWindowMs: 40 });

  // Press Up -> schedules 40ms chord timer, nothing delivered yet
  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  state = res.state;

  // Press Right within window -> cancels timer and dispatches NE (2) immediately
  res = movementKeyDown(state, key("ArrowRight"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 2, runId: 1 },
  ]);
  state = res.state;

  // Releasing Right then Up in toggle mode preserves NE without sending Up or stop
  res = movementKeyUp(state, key("ArrowRight"), c);
  assert.deepEqual(res.effects, []);
  state = res.state;
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, []);
});

test("quick single-arrow tap inside chordWindowMs dispatches exactly once in toggle mode and steps+stops in holdToMove", () => {
  // Toggle mode
  let state = createMovementChordState();
  const toggleCtx = ctx({ holdToMove: false, chordWindowMs: 40 });

  let res = movementKeyDown(state, key("ArrowLeft"), toggleCtx);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  state = res.state;

  // Released before timer expires -> cancels timer and sends 7 once (no release)
  res = movementKeyUp(state, key("ArrowLeft"), toggleCtx);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 7, runId: 1 },
  ]);
  state = res.state;

  // Stale timer callback does nothing
  res = movementChordTimeout(state, 1, toggleCtx);
  assert.deepEqual(res.effects, []);

  // holdToMove mode
  let holdState = createMovementChordState();
  const holdCtx = ctx({ holdToMove: true, chordWindowMs: 40 });

  res = movementKeyDown(holdState, key("ArrowDown"), holdCtx);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  holdState = res.state;

  // Quick tap in holdToMove dispatches direction 5 now and defers release so
  // press and stop do not collapse in the same engine input phase.
  res = movementKeyUp(holdState, key("ArrowDown"), holdCtx);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 5, runId: 1 },
    { type: "scheduleTapRelease", timerId: 2, delayMs: QUICK_TAP_RELEASE_MS },
  ]);
  holdState = res.state;

  // When the deferred quick-tap release fires, it emits release once.
  const released = movementTapReleaseTimeout(holdState, 2, holdCtx);
  assert.deepEqual(released.effects, [{ type: "release", runId: 1 }]);
  // Stale timeout does nothing.
  assert.deepEqual(movementTapReleaseTimeout(released.state, 2, holdCtx).effects, []);
});

test("holdToMove quick tap deferred release cancels cleanly on next keydown or ownership loss", () => {
  const holdCtx = ctx({ holdToMove: true, chordWindowMs: 40 });

  // Next keydown cancels deferred release; same heading suppresses duplicate send
  let state = createMovementChordState();
  state = movementKeyDown(state, key("ArrowDown"), holdCtx).state;
  state = movementKeyUp(state, key("ArrowDown"), holdCtx).state;
  const res = movementKeyDown(state, key("ArrowRight"), holdCtx);
  assert.deepEqual(res.effects, [
    { type: "cancelTapRelease", timerId: 2 },
    { type: "scheduleChord", timerId: 3, delayMs: 40 },
  ]);

  // Ownership loss during deferred release cancels timer and releases immediately
  let state2 = createMovementChordState();
  state2 = movementKeyDown(state2, key("ArrowDown"), holdCtx).state;
  state2 = movementKeyUp(state2, key("ArrowDown"), holdCtx).state;
  const lost = movementLoseOwnership(state2, { holdToMove: true });
  assert.deepEqual(lost.effects, [
    { type: "cancelTapRelease", timerId: 2 },
    { type: "release", runId: 1 },
  ]);
});

test("holdToMove suppresses identical heading when pressing Numpad8 while holding ArrowUp", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Pressing Numpad8 (also north = 1) must NOT re-send 1 (which would toggle AGI off)
  res = movementKeyDown(state, key("8", { code: "Numpad8", location: 3 }), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Releasing Numpad8 while ArrowUp is still held keeps heading 1 with no extra send
  res = movementKeyUp(state, key("8", { code: "Numpad8", location: 3 }), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Releasing ArrowUp stops movement
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
});

test("toggle mode with chordWindowMs 0 dispatches opposite cardinal press instead of swallowing it", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: false, chordWindowMs: 0 });

  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Pressing ArrowDown while ArrowUp is still held must select south (5)
  res = movementKeyDown(state, key("ArrowDown"), c);
  assert.equal(res.handled, true);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 5, runId: 1 }]);
  state = res.state;

  assert.deepEqual(movementKeyUp(state, key("ArrowUp"), c).effects, []);
  state = movementKeyUp(state, key("ArrowUp"), c).state;
  assert.deepEqual(movementKeyUp(state, key("ArrowDown"), c).effects, []);
});

test("toggle mode quick tap of ArrowUp inside chordWindowMs still dispatches while Numpad9 is held", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: false, chordWindowMs: 40 });

  let res = movementKeyDown(state, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 2, runId: 1 }]);
  state = res.state;

  res = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  state = res.state;

  // Releasing ArrowUp before the chord window elapses still dispatches Up (1)
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 1, runId: 1 },
  ]);
});

test("movement driver delivers hold.key release to originating run across walkthrough handoff and blocks keydowns during historyView.loading", () => {
  const sent: number[] = [];
  const timers = new Map<number, () => void>();
  let nextHandle = 1;
  const running = true;
  let walkthroughActive = false;
  let historyLoading = false;
  const historyActive = false;

  const isRunActive = () => running && !walkthroughActive && !historyLoading && !historyActive;
  const driver = createMovementDriver({
    isRunActive,
    isRunning: () => running,
    isHoldToMove: () => true,
    chordWindowMs: () => 0,
    sendDirection: (dir) => sent.push(dir),
    setTimer: (fn) => {
      const id = nextHandle++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  // Hold Right in live play -> sends 3
  assert.equal(driver.keyDown(key("ArrowRight")), true);
  assert.deepEqual(sent, [3]);

  // Walkthrough activates -> must deliver release (0) to originating live run before transferring ownership
  walkthroughActive = true;
  driver.syncRunActive(isRunActive());
  assert.deepEqual(sent, [3, 0]);

  // Keydowns during walkthrough are not admitted
  assert.equal(driver.keyDown(key("ArrowLeft")), false);
  assert.deepEqual(sent, [3, 0]);

  // Return to live play, hold Left -> sends 7
  walkthroughActive = false;
  driver.syncRunActive(isRunActive());
  assert.equal(driver.keyDown(key("ArrowLeft")), true);
  assert.deepEqual(sent, [3, 0, 7]);

  // historyView.loading starts -> releases live run (0) and blocks new movement keydowns during handoff
  historyLoading = true;
  driver.syncRunActive(isRunActive());
  assert.deepEqual(sent, [3, 0, 7, 0]);
  assert.equal(driver.keyDown(key("ArrowUp")), false);
  assert.deepEqual(sent, [3, 0, 7, 0]);
});

test("direct numpad diagonals, nav-key aliases, keypad fallback, and modifiers bypass physical-arrow chording", () => {
  const c = ctx({ holdToMove: true, chordWindowMs: 40 });

  // Numpad diagonals dispatch immediately with no chord delay
  for (const [digit, code, dir] of [
    ["7", "Numpad7", 8],
    ["9", "Numpad9", 2],
    ["1", "Numpad1", 6],
    ["3", "Numpad3", 4],
    ["8", "Numpad8", 1],
  ] as const) {
    let state = createMovementChordState();
    const down = movementKeyDown(state, key(digit, { code, location: 3 }), c);
    assert.equal(down.handled, true);
    assert.deepEqual(down.effects, [{ type: "direction", dir, runId: 1 }]);
    state = down.state;
    // Keyup with changed NumLock key label still matches by physical code
    const up = movementKeyUp(state, key("Home", { code, location: 3 }), c);
    assert.equal(up.handled, true);
    assert.deepEqual(up.effects, [{ type: "release", runId: 1 }]);
  }

  // Keypad location=3 fallback without code
  let fallbackState = createMovementChordState();
  const fbDown = movementKeyDown(fallbackState, key("9", { code: "Unidentified", location: 3 }), c);
  assert.deepEqual(fbDown.effects, [{ type: "direction", dir: 2, runId: 1 }]);
  fallbackState = fbDown.state;
  const fbUp = movementKeyUp(
    fallbackState,
    key("PageUp", { code: "Unidentified", location: 3 }),
    c,
  );
  assert.deepEqual(fbUp.effects, [{ type: "release", runId: 1 }]);

  // Navigation-key aliases (Home/PageUp/End/PageDown) dispatch immediately
  const nav = movementKeyDown(createMovementChordState(), key("PageUp", { code: "PageUp" }), c);
  assert.deepEqual(nav.effects, [{ type: "direction", dir: 2, runId: 1 }]);

  // Modifiers, composition, center numpad 5, and ordinary digits are rejected
  for (const rejected of [
    key("ArrowUp", { shiftKey: true }),
    key("ArrowUp", { ctrlKey: true }),
    key("ArrowUp", { altKey: true }),
    key("ArrowUp", { metaKey: true }),
    key("ArrowUp", { isComposing: true }),
    key("5", { code: "Numpad5", location: 3 }),
    key("8", { code: "Digit8", location: 0 }),
  ]) {
    const res = movementKeyDown(createMovementChordState(), rejected, c);
    assert.equal(res.handled, false);
    assert.deepEqual(res.effects, []);
  }
});

test("mixed arrow and numpad input never chords across groups and restores remaining held key", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true, chordWindowMs: 40 });

  // Press ArrowUp -> pending chord timer 1
  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  state = res.state;

  // Press Numpad9 before timer expires -> cancels arrow chord and sends Numpad9 (2) directly
  res = movementKeyDown(state, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 2, runId: 1 },
  ]);
  state = res.state;

  // Release Numpad9 while ArrowUp is still held -> restores ArrowUp (1)
  res = movementKeyUp(state, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 1, runId: 1 }]);
  state = res.state;

  // Release ArrowUp -> stops
  res = movementKeyUp(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
});

test("ownership loss cancels a pending chord without delivering movement, and releases delivered holdToMove movement once to the originating run", () => {
  // Case 1: Pending chord (NOT yet delivered to worker) -> cancel only, no direction or release
  let pendingState = createMovementChordState();
  const c = ctx({ holdToMove: true, runId: 7, chordWindowMs: 40 });
  pendingState = movementKeyDown(pendingState, key("ArrowRight"), c).state;

  let lost = movementLoseOwnership(pendingState, { holdToMove: true });
  assert.deepEqual(lost.effects, [{ type: "cancelChord", timerId: 1 }]);
  // Subsequent keyup after ownership loss is a no-op
  assert.deepEqual(movementKeyUp(lost.state, key("ArrowRight"), c).effects, []);
  // Stale chord timeout after ownership loss is a no-op
  assert.deepEqual(movementChordTimeout(lost.state, 1, c).effects, []);

  // Case 2: Chord timer already fired (movement DELIVERED to run 7) -> emits one release to run 7
  let deliveredState = createMovementChordState();
  deliveredState = movementKeyDown(deliveredState, key("ArrowRight"), c).state;
  const fired = movementChordTimeout(deliveredState, 1, c);
  assert.deepEqual(fired.effects, [{ type: "direction", dir: 3, runId: 7 }]);
  deliveredState = fired.state;

  lost = movementLoseOwnership(deliveredState, { holdToMove: true });
  assert.deepEqual(lost.effects, [{ type: "release", runId: 7 }]);
  // A second ownership loss or late keyup never emits a duplicate release
  assert.deepEqual(movementLoseOwnership(lost.state, { holdToMove: true }).effects, []);
  assert.deepEqual(movementKeyUp(lost.state, key("ArrowRight"), c).effects, []);

  // Case 3: Delivered in toggle mode -> ownership loss clears held keys without sending release
  let toggleState = createMovementChordState();
  const tc = ctx({ holdToMove: false, runId: 9, chordWindowMs: 0 });
  toggleState = movementKeyDown(toggleState, key("ArrowRight"), tc).state;
  const toggleLost = movementLoseOwnership(toggleState, { holdToMove: false });
  assert.deepEqual(toggleLost.effects, []);
});

test("keyup matches a held movement key even if a modifier is pressed before release", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  state = movementKeyDown(state, key("ArrowRight"), c).state;
  const up = movementKeyUp(state, key("ArrowRight", { shiftKey: true }), c);
  assert.equal(up.handled, true);
  assert.deepEqual(up.effects, [{ type: "release", runId: 1 }]);
});

test("mixed holdToMove press sequence Numpad9 -> Left -> Numpad3 restores Left on releasing Numpad3", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true });

  // Press Numpad9 (2)
  let res = movementKeyDown(state, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 2, runId: 1 }]);
  state = res.state;

  // Press ArrowLeft (7)
  res = movementKeyDown(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 7, runId: 1 }]);
  state = res.state;

  // Press Numpad3 (4)
  res = movementKeyDown(state, key("3", { code: "Numpad3", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 4, runId: 1 }]);
  state = res.state;

  // Release Numpad3 -> restores ArrowLeft (7, most recent remaining press), not Numpad9 (2)
  res = movementKeyUp(state, key("3", { code: "Numpad3", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 7, runId: 1 }]);
  state = res.state;

  // Release ArrowLeft -> restores Numpad9 (2)
  res = movementKeyUp(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [{ type: "direction", dir: 2, runId: 1 }]);
  state = res.state;

  // Release Numpad9 -> stops
  res = movementKeyUp(state, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(res.effects, [{ type: "release", runId: 1 }]);
});

test("quick hold.key tap inside chordWindowMs survives a 100ms AGI cycle (v10=2) and stops after one cycle", () => {
  // Pure cycle-hook verification
  const holdCtx = ctx({ holdToMove: true, chordWindowMs: 40, cycle: 10 });
  let state = createMovementChordState();
  state = movementKeyDown(state, key("ArrowDown"), holdCtx).state;
  state = movementKeyUp(state, key("ArrowDown"), holdCtx).state;

  // Same cycle does not release yet
  let cyc = movementEngineCycle(state, 10, holdCtx);
  assert.deepEqual(cyc.effects, []);

  // Next cycle cancels fallback timer and emits release
  cyc = movementEngineCycle(state, 11, holdCtx);
  assert.deepEqual(cyc.effects, [
    { type: "cancelTapRelease", timerId: 2 },
    { type: "release", runId: 1 },
  ]);

  // Real Engine + workerHarness verification at v10 = 2 (100ms cycle)
  const { ctx: worker } = workerHarness(
    gameContainer(
      [
        `if (!isset(f200)) {
          set(f200); assignn(v10, 2); load.view(0); animate.obj(0); set.view(0, 0);
          position(0, 80, 120); draw(0); assignn(v99, 1); step.size(0, v99); hold.key();
        } return;`,
      ],
      (game) =>
        game.putResource(
          "view",
          0,
          buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
        ),
    ),
  );
  // Drive both the worker's CycleClock and the movement driver from one virtual clock
  let now = 0;
  worker.ports.now = () => now;
  worker.run.clocks.cycle.reset(now);
  // Boot cycle 0 so v10 = 2 (100ms) and hold.key() are active
  worker.fns.hostTick();
  assert.equal(worker.run.engine!.vars[10], 2);
  assert.equal(worker.run.cycle.cycleCount, 1);

  let nextHandle = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const advanceTo = (target: number) => {
    now = target;
    for (const [id, entry] of [...timers]) {
      if (entry.due <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
    worker.fns.hostTick();
  };

  const driver = createMovementDriver({
    isRunActive: () => true,
    isRunning: () => true,
    isHoldToMove: () => true,
    chordWindowMs: () => 40,
    getCycle: () => worker.run.cycle.cycleCount,
    sendDirection: (dir) =>
      worker.fns.onDirection({ type: "direction", dir, releaseEligible: true }),
    setTimer: (fn, delayMs) => {
      const id = nextHandle++;
      timers.set(id, { due: now + delayMs, fn });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  // Quick 15ms tap of ArrowDown inside 40ms chord window
  driver.keyDown(key("ArrowDown"));
  advanceTo(15);
  driver.keyUp(key("ArrowDown"));

  // At 60ms (before the 100ms v10=2 cycle fires), neither cycle nor fallback timer has released yet
  advanceTo(60);
  assert.equal(worker.run.cycle.cycleCount, 1, "no cycle has fired yet at 60ms for v10=2");
  assert.equal(timers.size, 1, "fallback release timer stays armed past 60ms for a 100ms cycle");

  // At 100ms, the 100ms cycle fires: ego moves south from y=120 to y=121
  advanceTo(100);
  assert.equal(worker.run.cycle.cycleCount, 2);
  const ego = worker.run.engine!.screenObjects[0]!;
  assert.equal(ego.y, 121, "ego advances one step on the next 100ms cycle");

  // Host notifies cycle advance -> cancels fallback timer and releases movement
  driver.notifyCycle(worker.run.cycle.cycleCount);
  assert.equal(timers.size, 0, "cycle advance cancels fallback release timer");

  // Subsequent 100ms cycles keep ego stopped at y=121
  advanceTo(200);
  advanceTo(300);
  assert.equal(ego.y, 121, "ego stops cleanly after the single stepped cycle");
  assert.equal(worker.run.engine!.vars[6], 0, "ego direction cleared to 0");
});

test("ownership loss cancels a pending arrow chord and still releases earlier delivered holdToMove movement", () => {
  let state = createMovementChordState();
  const c = ctx({ holdToMove: true, runId: 4, chordWindowMs: 40 });

  // Deliver Numpad9 immediately to run 4
  state = movementKeyDown(state, key("9", { code: "Numpad9", location: 3 }), c).state;
  // Also press ArrowUp, which schedules a pending chord timer while Numpad9 is already delivered
  const arrow = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(arrow.effects, [{ type: "scheduleChord", timerId: 1, delayMs: 40 }]);
  state = arrow.state;

  // Losing ownership cancels the pending chord AND releases the already-delivered run 4 movement
  const lost = movementLoseOwnership(state, { holdToMove: true });
  assert.deepEqual(lost.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "release", runId: 4 },
  ]);
});

test("movementFlushPending cancels the chord timer, emits the pending arrow once, and fences stale runs", () => {
  assert.equal(CHORD_WINDOW_MS, 40);
  const c = ctx({ holdToMove: true, runId: 3, chordWindowMs: CHORD_WINDOW_MS, cycle: 10 });
  let state = createMovementChordState();

  // No-op when nothing is pending
  assert.deepEqual(movementFlushPending(state, c).effects, []);

  // Pending arrow flushes immediately and clears timer
  state = movementKeyDown(state, key("ArrowUp"), c).state;
  const flushed = movementFlushPending(state, c);
  assert.equal(flushed.handled, true);
  assert.deepEqual(flushed.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 1, runId: 3 },
  ]);
  state = flushed.state;

  // Stale chord timeout after flush does nothing
  assert.deepEqual(movementChordTimeout(state, 1, c).effects, []);

  // Releasing the flushed arrow on the SAME cycle defers release across one engine cycle
  const sameCycleRelease = movementKeyUp(state, key("ArrowUp"), c);
  assert.deepEqual(sameCycleRelease.effects, [
    { type: "scheduleTapRelease", timerId: 2, delayMs: QUICK_TAP_RELEASE_MS },
  ]);
  assert.deepEqual(movementEngineCycle(sameCycleRelease.state, 10, c).effects, []);
  const afterOneCycle = movementEngineCycle(sameCycleRelease.state, 11, c);
  assert.deepEqual(afterOneCycle.effects, [
    { type: "cancelTapRelease", timerId: 2 },
    { type: "release", runId: 3 },
  ]);

  // Releasing a flushed arrow AFTER a cycle has already advanced releases immediately
  let laterState = movementKeyDown(createMovementChordState(), key("ArrowUp"), c).state;
  laterState = movementFlushPending(laterState, c).state;
  const laterRelease = movementKeyUp(laterState, key("ArrowUp"), { ...c, cycle: 11 });
  assert.deepEqual(laterRelease.effects, [{ type: "release", runId: 3 }]);

  // Stale runId fences direction emission while still cancelling the timer
  const pendingOtherRun = movementKeyDown(createMovementChordState(), key("ArrowLeft"), c).state;
  const fenced = movementFlushPending(pendingOtherRun, { ...c, runId: 4 });
  assert.equal(fenced.handled, false);
  assert.deepEqual(fenced.effects, [{ type: "cancelChord", timerId: 1 }]);
});

test("flushed hold.key quick tap survives a 100ms AGI cycle (v10=2) and stops after one step", () => {
  const { ctx: worker } = workerHarness(
    gameContainer(
      [
        `if (!isset(f200)) {
          set(f200); assignn(v10, 2); load.view(0); animate.obj(0); set.view(0, 0);
          position(0, 80, 120); draw(0); assignn(v99, 1); step.size(0, v99); hold.key();
        } return;`,
      ],
      (game) =>
        game.putResource(
          "view",
          0,
          buildView({ loops: [{ cels: [{ width: 1, height: 1, pixels: [1] }] }] }),
        ),
    ),
  );
  let now = 0;
  worker.ports.now = () => now;
  worker.run.clocks.cycle.reset(now);
  worker.fns.hostTick();
  assert.equal(worker.run.engine!.vars[10], 2);
  assert.equal(worker.run.cycle.cycleCount, 1);

  let nextHandle = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const advanceTo = (target: number) => {
    now = target;
    for (const [id, entry] of [...timers]) {
      if (entry.due <= now) {
        timers.delete(id);
        entry.fn();
      }
    }
    worker.fns.hostTick();
  };

  const driver = createMovementDriver({
    isRunActive: () => true,
    isRunning: () => true,
    isHoldToMove: () => true,
    chordWindowMs: () => CHORD_WINDOW_MS,
    getCycle: () => worker.run.cycle.cycleCount,
    sendDirection: (dir) =>
      worker.fns.onDirection({ type: "direction", dir, releaseEligible: true }),
    setTimer: (fn, delayMs) => {
      const id = nextHandle++;
      timers.set(id, { due: now + delayMs, fn });
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  // Press ArrowDown, flush it for F1 at 10ms, and release ArrowDown at 15ms (same 100ms cycle).
  driver.keyDown(key("ArrowDown"));
  advanceTo(10);
  driver.flushPending();
  worker.fns.onKey({ type: "key", code: 0x3b00 });
  advanceTo(15);
  driver.keyUp(key("ArrowDown"));

  // At 60ms (still cycle 1), release stays deferred so ego can take its step.
  advanceTo(60);
  assert.equal(worker.run.cycle.cycleCount, 1);
  assert.equal(timers.size, 1);

  // At 100ms, cycle 2 runs and ego steps south from y=120 to y=121.
  advanceTo(100);
  assert.equal(worker.run.cycle.cycleCount, 2);
  const ego = worker.run.engine!.screenObjects[0]!;
  assert.equal(ego.y, 121, "flushed quick tap still steps one cycle before stopping");

  // Cycle advance cancels fallback timer and releases movement.
  driver.notifyCycle(worker.run.cycle.cycleCount);
  assert.equal(timers.size, 0);

  advanceTo(200);
  advanceTo(300);
  assert.equal(ego.y, 121, "ego stays stopped after the single stepped cycle");
  assert.equal(worker.run.engine!.vars[6], 0, "ego direction cleared to 0");
});

test("toggle mode direct keypad press inside chordWindowMs flushes pending arrow first", () => {
  const c = ctx({ holdToMove: false, chordWindowMs: CHORD_WINDOW_MS });

  // From rest: physical ArrowUp followed by Numpad8 inside 40ms delivers [1, 1] (start then stop)
  let state = createMovementChordState();
  state = movementKeyDown(state, key("ArrowUp"), c).state;
  const sameDir = movementKeyDown(state, key("8", { code: "Numpad8", location: 3 }), c);
  assert.equal(sameDir.handled, true);
  assert.deepEqual(sameDir.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 1, runId: 1 },
    { type: "direction", dir: 1, runId: 1 },
  ]);

  // Physical ArrowUp followed by Numpad9 inside 40ms delivers [1, 2]
  let state2 = createMovementChordState();
  state2 = movementKeyDown(state2, key("ArrowUp"), c).state;
  const otherDir = movementKeyDown(state2, key("9", { code: "Numpad9", location: 3 }), c);
  assert.deepEqual(otherDir.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 1, runId: 1 },
    { type: "direction", dir: 2, runId: 1 },
  ]);
});

test("toggle mode flushes a pending arrow before starting a chord window for an opposite arrow", () => {
  const c = ctx({ holdToMove: false, chordWindowMs: CHORD_WINDOW_MS });
  let state = createMovementChordState();

  let res = movementKeyDown(state, key("ArrowUp"), c);
  assert.deepEqual(res.effects, [{ type: "scheduleChord", timerId: 1, delayMs: CHORD_WINDOW_MS }]);
  state = res.state;

  // Pressing opposite ArrowDown within the chord window flushes ArrowUp first,
  // then opens a fresh chord window for ArrowDown (so Down+Left can still chord).
  res = movementKeyDown(state, key("ArrowDown"), c);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 1 },
    { type: "direction", dir: 1, runId: 1 },
    { type: "scheduleChord", timerId: 2, delayMs: CHORD_WINDOW_MS },
  ]);
  state = res.state;

  // Pressing ArrowLeft combines with pending ArrowDown into SW (6)
  res = movementKeyDown(state, key("ArrowLeft"), c);
  assert.deepEqual(res.effects, [
    { type: "cancelChord", timerId: 2 },
    { type: "direction", dir: 6, runId: 1 },
  ]);
});
