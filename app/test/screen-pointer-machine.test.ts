import { test } from "node:test";
import assert from "node:assert/strict";
import { frameTask } from "../src/ui/frameTask.ts";
import {
  LONG_PRESS_MS,
  createScreenPointerState,
  screenPointerCancel,
  screenPointerClick,
  screenPointerContextMenu,
  screenPointerDown,
  screenPointerLongPressMoved,
  screenPointerLongPressTimeout,
  screenPointerLostCapture,
  screenPointerModeChange,
  screenPointerMoveRole,
  screenPointerUp,
  type ScreenPointerContext,
  type ScreenPointerDownEvent,
} from "../src/play/screenPointerMachine.ts";

function ctx(overrides: Partial<ScreenPointerContext> = {}): ScreenPointerContext {
  return {
    inspectorDocked: false,
    presentation: "amiga",
    amigaMenuReady: true,
    amigaMenuOpen: false,
    ...overrides,
  };
}

function down(overrides: Partial<ScreenPointerDownEvent> = {}): ScreenPointerDownEvent {
  return {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    isPrimary: true,
    clientX: 100,
    clientY: 50,
    titleBarPoint: null,
    menuPoint: { x: 100, y: 50 },
    ...overrides,
  };
}

test("second finger does not cancel active long press or turn a fired long press into a tap", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  // Finger 1 presses on the Amiga title bar -> starts long press timer 1
  let res = screenPointerDown(
    state,
    down({
      pointerId: 1,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 120, y: 4 },
    }),
    c,
  );
  assert.deepEqual(res.effects, [{ type: "startLongPress", timerId: 1, delayMs: LONG_PRESS_MS }]);
  state = res.state;
  assert.equal(screenPointerMoveRole(state, 1), "long-press");
  assert.equal(screenPointerMoveRole(state, 2), "none");

  // Finger 2 touches down -> completely ignored (does NOT cancel Finger 1's timer)
  res = screenPointerDown(
    state,
    down({ pointerId: 2, pointerType: "touch", isPrimary: false, clientX: 200, clientY: 140 }),
    c,
  );
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Finger 2 moves off title bar and cancels -> ignored
  res = screenPointerLongPressMoved(state, 2, false);
  assert.deepEqual(res.effects, []);
  res = screenPointerCancel(state, 2);
  assert.deepEqual(res.effects, []);
  res = screenPointerUp(state, { pointerId: 2, button: 0, clientX: 200, clientY: 140 });
  assert.deepEqual(res.effects, []);

  // Finger 1's long-press timer fires -> opens sticky Amiga menu
  res = screenPointerLongPressTimeout(state, 1, true);
  assert.deepEqual(res.effects, [{ type: "menuOpenSticky", x: 120, y: 4 }]);
  state = res.state;

  // Finger 2 touches down AGAIN after long-press fired -> must NOT clear fired flag!
  res = screenPointerDown(state, down({ pointerId: 3, pointerType: "touch", isPrimary: false }), c);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Finger 1 lifts -> suppresses its synthetic click
  res = screenPointerUp(state, { pointerId: 1, button: 0, clientX: 100, clientY: 50 });
  assert.deepEqual(res.effects, [{ type: "cancelMoveFrame" }]);
  state = res.state;

  // Another pointer's primary click must NOT consume Finger 1's suppression
  res = screenPointerClick(state, {
    pointerId: 3,
    pointerType: "touch",
    button: 0,
    clientX: 200,
    clientY: 140,
  });
  assert.deepEqual(res.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 200, clientY: 140 },
  ]);
  state = res.state;

  // Synthetic click from Finger 1's long press is STILL suppressed (never becomes a tap)
  res = screenPointerClick(state, {
    pointerId: 1,
    pointerType: "touch",
    button: 0,
    clientX: 100,
    clientY: 50,
  });
  assert.deepEqual(res.effects, []);
});

test("implicit lostpointercapture after long-press pointerup preserves click suppression while mid-drag lostpointercapture cancels", () => {
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  // Touch long-press -> pointerup -> implicit lostpointercapture -> synthetic click stays suppressed
  let state = createScreenPointerState();
  state = screenPointerDown(
    state,
    down({
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 100, y: 4 },
    }),
    c,
  ).state;
  state = screenPointerLongPressTimeout(state, 1, true).state;
  state = screenPointerUp(state, { pointerId: 7, button: 0, clientX: 100, clientY: 4 }).state;

  // Browser fires implicit lostpointercapture right after pointerup
  let res = screenPointerLostCapture(state, 7);
  assert.deepEqual(res.effects, []);
  state = res.state;

  // Synthetic click must STILL be suppressed (both with pointerId and without)
  res = screenPointerClick(state, {
    pointerId: 7,
    pointerType: "touch",
    button: 0,
    clientX: 100,
    clientY: 4,
  });
  assert.deepEqual(res.effects, []);

  // Mid-drag lostpointercapture still cancels an active menu-drag
  let dragState = createScreenPointerState();
  dragState = screenPointerDown(
    dragState,
    down({
      pointerId: 2,
      pointerType: "mouse",
      button: 2,
      clientX: 70,
      clientY: 4,
      menuPoint: { x: 70, y: 4 },
    }),
    c,
  ).state;
  const aborted = screenPointerLostCapture(dragState, 2);
  assert.deepEqual(aborted.effects, [{ type: "cancelMoveFrame" }, { type: "menuCancel" }]);
});

test("keyboard contextmenu does not consume a pending mouse right-button owner", () => {
  const playCtx = ctx({ inspectorDocked: false, presentation: "amiga", amigaMenuReady: true });
  const createCtx = ctx({ inspectorDocked: true, presentation: "amiga", amigaMenuReady: true });

  let state = createScreenPointerState();
  // Right-drag in Amiga Play, release, then switch to Create before Windows contextmenu arrives
  state = screenPointerDown(
    state,
    down({
      pointerId: 1,
      pointerType: "mouse",
      button: 2,
      clientX: 70,
      clientY: 4,
      menuPoint: { x: 70, y: 4 },
    }),
    playCtx,
  ).state;
  state = screenPointerUp(state, { pointerId: 1, button: 2, clientX: 70, clientY: 4 }).state;
  state = screenPointerModeChange(state, true).state;

  // Keyboard contextmenu (button 0) asks Create (mode on stage) without consuming Play's saved mouse owner
  let res = screenPointerContextMenu(state, { button: 0, clientX: 160, clientY: 100 }, createCtx);
  assert.deepEqual(res.effects, [
    { type: "preventDefault" },
    { type: "openCreateRoomMenu", clientX: 160, clientY: 100 },
  ]);
  state = res.state;

  // Delayed mouse right-button contextmenu (button 2) still sees Play's strip owner (not Create's room menu)
  res = screenPointerContextMenu(state, { button: 2, clientX: 160, clientY: 100 }, createCtx);
  assert.deepEqual(res.effects, [{ type: "preventDefault" }]);
});

test("uncaptured mouse drag released outside .screen or off-window does not block subsequent touch taps", () => {
  const c = ctx({ presentation: "pc", amigaMenuReady: false });

  // Case 1: mouse released outside .screen (retired via window pointerup -> screenPointerCancel)
  let state = createScreenPointerState();
  state = screenPointerDown(
    state,
    down({ pointerId: 1, pointerType: "mouse", button: 0 }),
    c,
  ).state;
  state = screenPointerCancel(state, 1).state;
  state = screenPointerDown(
    state,
    down({ pointerId: 2, pointerType: "touch", button: 0, isPrimary: true }),
    c,
  ).state;
  state = screenPointerUp(state, { pointerId: 2, button: 0, clientX: 40, clientY: 60 }).state;
  let click = screenPointerClick(state, {
    pointerId: 2,
    pointerType: "touch",
    button: 0,
    clientX: 40,
    clientY: 60,
  });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 40, clientY: 60 },
  ]);

  // Case 2: mouse released off-window (no pointerup ever reaches page) -> touch press retires stale mouse active
  let state2 = createScreenPointerState();
  state2 = screenPointerDown(
    state2,
    down({ pointerId: 1, pointerType: "mouse", button: 0 }),
    c,
  ).state;
  state2 = screenPointerDown(
    state2,
    down({ pointerId: 2, pointerType: "touch", button: 0, isPrimary: true }),
    c,
  ).state;
  state2 = screenPointerUp(state2, { pointerId: 2, button: 0, clientX: 45, clientY: 65 }).state;
  click = screenPointerClick(state2, {
    pointerId: 2,
    pointerType: "touch",
    button: 0,
    clientX: 45,
    clientY: 65,
  });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 45, clientY: 65 },
  ]);
});

test("flushing a frame-coalesced pointermove off the title bar before long-press expiry prevents stale menu open", () => {
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });
  let queuedFrame: FrameRequestCallback | null = null;
  const moveTask = frameTask(
    (cb) => {
      queuedFrame = cb;
      return 1;
    },
    () => {
      queuedFrame = null;
    },
  );

  let state = createScreenPointerState();
  state = screenPointerDown(
    state,
    down({
      pointerId: 5,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 80, y: 4 },
    }),
    c,
  ).state;

  // Move off title bar queued into frameTask right before the 500ms timer fires
  assert.equal(screenPointerMoveRole(state, 5), "long-press");
  moveTask.schedule(() => {
    state = screenPointerLongPressMoved(state, 5, false).state;
  });
  assert.notEqual(queuedFrame, null);

  // Flushing queued move before evaluating long-press expiry cancels menu open
  moveTask.flush();
  const res = screenPointerLongPressTimeout(state, 1, true);
  assert.deepEqual(res.effects, []);
});

test("long press cancelled by pointercancel or blur never leaves stale suppression for a later mouse click", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  // Finger 1 long-presses and opens menu
  state = screenPointerDown(
    state,
    down({
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 80, y: 5 },
    }),
    c,
  ).state;
  state = screenPointerLongPressTimeout(state, 1, true).state;

  // Finger 1 is cancelled (e.g. OS gesture / blur) instead of normal click
  let res = screenPointerCancel(state, 7);
  assert.deepEqual(res.effects, [{ type: "cancelMoveFrame" }]);
  state = res.state;

  // Subsequent mouse click (even direct click without pointerdown) is NOT swallowed and reports mouse
  res = screenPointerClick(state, { button: 0, clientX: 160, clientY: 100 });
  assert.deepEqual(res.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 160, clientY: 100 },
  ]);
});

test("long press followed by pointerup without a browser click does not swallow the next mouse click", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  state = screenPointerDown(
    state,
    down({
      pointerId: 7,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 80, y: 5 },
    }),
    c,
  ).state;
  state = screenPointerLongPressTimeout(state, 1, true).state;
  state = screenPointerUp(state, { pointerId: 7, button: 0, clientX: 80, clientY: 5 }).state;

  // Browser emitted no click for the long press; next gesture is a mouse click
  state = screenPointerDown(
    state,
    down({ pointerId: 1, pointerType: "mouse", button: 0 }),
    c,
  ).state;
  state = screenPointerUp(state, { pointerId: 1, button: 0, clientX: 160, clientY: 100 }).state;
  const click = screenPointerClick(state, { button: 0, clientX: 160, clientY: 100 });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 160, clientY: 100 },
  ]);
});

test("hybrid touch-then-mouse never leaks touch pointerType into a later mouse click", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "pc", amigaMenuReady: false });

  // Cancelled touch drag
  state = screenPointerDown(
    state,
    down({ pointerId: 10, pointerType: "touch", isPrimary: true }),
    c,
  ).state;
  state = screenPointerCancel(state, 10).state;

  // Direct click afterwards defaults to mouse, never leaked "touch"
  let click = screenPointerClick(state, { button: 0, clientX: 120, clientY: 90 });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 120, clientY: 90 },
  ]);
  state = click.state;

  // Normal touch tap emits touch once, then clears so a later click without pointerdown is mouse
  state = screenPointerDown(
    state,
    down({ pointerId: 11, pointerType: "touch", isPrimary: true }),
    c,
  ).state;
  state = screenPointerUp(state, { pointerId: 11, button: 0, clientX: 50, clientY: 50 }).state;
  click = screenPointerClick(state, { button: 0, clientX: 50, clientY: 50 });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 50, clientY: 50 },
  ]);
  state = click.state;

  click = screenPointerClick(state, { button: 0, clientX: 60, clientY: 60 });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 60, clientY: 60 },
  ]);
});

test("moving off the title bar cancels pending long-press timer while preserving tap completion", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  state = screenPointerDown(
    state,
    down({
      pointerId: 4,
      pointerType: "touch",
      isPrimary: true,
      titleBarPoint: { x: 50, y: 4 },
    }),
    c,
  ).state;

  // Pointer moves below TITLE_BAR_BOTTOM -> cancels timer 1
  let res = screenPointerLongPressMoved(state, 4, false);
  assert.deepEqual(res.effects, [{ type: "cancelLongPress", timerId: 1 }]);
  state = res.state;

  // Stale timer callback does nothing
  res = screenPointerLongPressTimeout(state, 1, true);
  assert.deepEqual(res.effects, []);

  // Lifting produces a normal touch tap
  state = screenPointerUp(state, { pointerId: 4, button: 0, clientX: 50, clientY: 80 }).state;
  res = screenPointerClick(state, { button: 0, clientX: 50, clientY: 80 });
  assert.deepEqual(res.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 50, clientY: 80 },
  ]);
});

test("Amiga right-button menu drag captures pointer, handles release and lostpointercapture/pointercancel", () => {
  let state = createScreenPointerState();
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  let res = screenPointerDown(
    state,
    down({
      pointerId: 1,
      pointerType: "mouse",
      button: 2,
      clientX: 70,
      clientY: 4,
      menuPoint: { x: 70, y: 4 },
    }),
    c,
  );
  assert.deepEqual(res.effects, [
    { type: "preventDefault" },
    { type: "capturePointer", pointerId: 1 },
    { type: "menuOpen", x: 70, y: 4 },
  ]);
  state = res.state;
  assert.equal(screenPointerMoveRole(state, 1), "menu-drag");

  // Context menu during drag is suppressed by strip owner
  res = screenPointerContextMenu(state, { button: 2, clientX: 70, clientY: 4 }, c);
  assert.deepEqual(res.effects, [{ type: "preventDefault" }]);
  state = res.state;

  // Normal release emits releasePointer + cancelMoveFrame + menuRelease
  res = screenPointerUp(state, { pointerId: 1, button: 2, clientX: 70, clientY: 25 });
  assert.deepEqual(res.effects, [
    { type: "cancelMoveFrame" },
    { type: "releasePointer", pointerId: 1 },
    { type: "menuRelease", clientX: 70, clientY: 25 },
  ]);
  state = res.state;

  // Follow-up lostpointercapture after releasePointerCapture is a no-op
  res = screenPointerCancel(state, 1);
  assert.deepEqual(res.effects, []);

  // Second drag interrupted by lostpointercapture/pointercancel emits menuCancel
  state = screenPointerDown(
    state,
    down({ pointerId: 2, pointerType: "mouse", button: 2, clientX: 70, clientY: 4 }),
    c,
  ).state;
  res = screenPointerCancel(state, 2);
  assert.deepEqual(res.effects, [{ type: "cancelMoveFrame" }, { type: "menuCancel" }]);
});

test("Create right-button ownership survives mode switches and keyboard contextmenu asks the active mode", () => {
  // 1. Play right-drag interrupted by switch into Create keeps strip owner for delayed Windows contextmenu
  let state = createScreenPointerState();
  const playCtx = ctx({ inspectorDocked: false, presentation: "amiga", amigaMenuReady: true });
  const createCtx = ctx({ inspectorDocked: true, presentation: "amiga", amigaMenuReady: true });

  state = screenPointerDown(
    state,
    down({ pointerId: 1, pointerType: "mouse", button: 2, clientX: 70, clientY: 4 }),
    playCtx,
  ).state;
  let res = screenPointerModeChange(state, true);
  assert.deepEqual(res.effects, [{ type: "cancelMoveFrame" }, { type: "menuCancel" }]);
  state = res.state;
  res = screenPointerContextMenu(state, { button: 2, clientX: 160, clientY: 100 }, createCtx);
  assert.deepEqual(res.effects, [{ type: "preventDefault" }]);
  state = res.state;

  // 2. Create right-press followed by switch to Play retires Create action and still consumes contextmenu
  state = screenPointerDown(
    state,
    down({ pointerId: 1, pointerType: "mouse", button: 2, clientX: 160, clientY: 100 }),
    createCtx,
  ).state;
  res = screenPointerModeChange(state, false);
  assert.deepEqual(res.effects, [{ type: "clearCreateRoomMenu" }]);
  state = res.state;
  res = screenPointerContextMenu(state, { button: 2, clientX: 160, clientY: 100 }, playCtx);
  assert.deepEqual(res.effects, [{ type: "preventDefault" }]);
  state = res.state;

  // 3. Keyboard contextmenu (button 0) asks the mode on stage, not a stale press owner
  state = screenPointerDown(
    state,
    down({ pointerId: 1, pointerType: "mouse", button: 2, clientX: 70, clientY: 4 }),
    playCtx,
  ).state;
  state = screenPointerUp(state, { pointerId: 1, button: 2, clientX: 70, clientY: 4 }).state;
  res = screenPointerContextMenu(state, { button: 0, clientX: 160, clientY: 100 }, createCtx);
  assert.deepEqual(res.effects, [
    { type: "preventDefault" },
    { type: "openCreateRoomMenu", clientX: 160, clientY: 100 },
  ]);

  // 4. Amiga right-click with strip withdrawn routes to game right-button handler
  const withdrawnCtx = ctx({
    inspectorDocked: false,
    presentation: "amiga",
    amigaMenuReady: false,
    amigaMenuOpen: false,
  });
  state = screenPointerDown(
    createScreenPointerState(),
    down({ pointerId: 1, pointerType: "mouse", button: 2, clientX: 160, clientY: 100 }),
    withdrawnCtx,
  ).state;
  res = screenPointerContextMenu(state, { button: 2, clientX: 160, clientY: 100 }, withdrawnCtx);
  assert.deepEqual(res.effects, [{ type: "amigaRightButton" }]);
});

test("synthetic touch pointerdown followed directly by click preserves touch tap and clears active candidate", () => {
  // Synthetic dispatchEvent('pointerdown', { pointerType: 'touch' }) + dispatchEvent('click')
  // omits pointerup; screenPointerClick must still preserve touch pointerType and retire active.
  let state = createScreenPointerState();
  state = screenPointerDown(
    state,
    down({ pointerId: 0, pointerType: "touch", button: 0, clientX: 100, clientY: 80 }),
    ctx(),
  ).state;
  const syntheticNoId = screenPointerClick(state, {
    pointerId: -1,
    pointerType: "",
    button: 0,
    clientX: 100,
    clientY: 80,
  });
  assert.deepEqual(syntheticNoId.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 100, clientY: 80 },
  ]);
  assert.equal(syntheticNoId.state.active, null);

  // Also when click carries the same pointerId without a preceding pointerup.
  state = screenPointerDown(
    createScreenPointerState(),
    down({ pointerId: 0, pointerType: "touch", button: 0, clientX: 100, clientY: 80 }),
    ctx(),
  ).state;
  const syntheticSameId = screenPointerClick(state, {
    pointerId: 0,
    pointerType: "",
    button: 0,
    clientX: 100,
    clientY: 80,
  });
  assert.deepEqual(syntheticSameId.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 100, clientY: 80 },
  ]);
  assert.equal(syntheticSameId.state.active, null);
});

test("WebKit synthetic mouse-typed click (pointerId 1, pointerType mouse) after touch pointerId 0 preserves touch tap and long-press suppression", () => {
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  // 1. WebKit touch tap: pointerdown(0, touch) -> pointerup(0) -> lostpointercapture(0) -> click(1, mouse)
  let state = createScreenPointerState();
  state = screenPointerDown(
    state,
    down({ pointerId: 0, pointerType: "touch", button: 0, isPrimary: true }),
    c,
  ).state;
  state = screenPointerUp(state, { pointerId: 0, button: 0, clientX: 160, clientY: 100 }).state;
  state = screenPointerLostCapture(state, 0).state;
  let click = screenPointerClick(state, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 160,
    clientY: 100,
  });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "touch", button: 0, clientX: 160, clientY: 100 },
  ]);
  assert.equal(click.state.completed, null);

  // A subsequent standalone mouse click (without touch completion) still reports mouse.
  click = screenPointerClick(click.state, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 160,
    clientY: 100,
  });
  assert.deepEqual(click.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 160, clientY: 100 },
  ]);

  // 2. WebKit touch long-press on Amiga title bar suppresses the trailing click(1, mouse)
  let lpState = createScreenPointerState();
  lpState = screenPointerDown(
    lpState,
    down({
      pointerId: 0,
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      titleBarPoint: { x: 100, y: 4 },
    }),
    c,
  ).state;
  lpState = screenPointerLongPressTimeout(lpState, 1, true).state;
  lpState = screenPointerUp(lpState, { pointerId: 0, button: 0, clientX: 100, clientY: 4 }).state;
  lpState = screenPointerLostCapture(lpState, 0).state;
  const suppressed = screenPointerClick(lpState, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 100,
    clientY: 4,
  });
  assert.deepEqual(suppressed.effects, []);
  assert.equal(suppressed.state.completed, null);
  assert.deepEqual(suppressed.state.suppressedClicks, []);
});

test("hybrid mouse press during a touch title-bar long press emits the real mouse click and still suppresses the long-press click", () => {
  const c = ctx({ presentation: "amiga", amigaMenuReady: true });

  // Finger 0 long-presses Amiga title bar -> opens sticky menu.
  let base = createScreenPointerState();
  base = screenPointerDown(
    base,
    down({
      pointerId: 0,
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      clientX: 100,
      clientY: 4,
      titleBarPoint: { x: 100, y: 4 },
    }),
    c,
  ).state;
  base = screenPointerLongPressTimeout(base, 1, true).state;

  // Real mouse button 0 presses elsewhere while finger 0 is still held down.
  base = screenPointerDown(
    base,
    down({ pointerId: 1, pointerType: "mouse", button: 0, clientX: 140, clientY: 28 }),
    c,
  ).state;

  // Lift finger 0, then release mouse 1.
  base = screenPointerUp(base, { pointerId: 0, button: 0, clientX: 100, clientY: 4 }).state;
  base = screenPointerUp(base, { pointerId: 1, button: 0, clientX: 140, clientY: 28 }).state;

  // 1. Hardware mouse click arrives first: must NOT be swallowed by finger 0's suppression.
  const afterMouseClick = screenPointerClick(base, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 140,
    clientY: 28,
  });
  assert.deepEqual(afterMouseClick.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 140, clientY: 28 },
  ]);

  // Delayed synthetic click from finger 0's long press is STILL suppressed
  // (both when tagged with touch pointerId 0 and when synthesized as WebKit pointerId 1 at (100, 4)).
  const chromiumDelayed = screenPointerClick(afterMouseClick.state, {
    pointerId: 0,
    pointerType: "touch",
    button: 0,
    clientX: 100,
    clientY: 4,
  });
  assert.deepEqual(chromiumDelayed.effects, []);

  const webkitDelayed = screenPointerClick(afterMouseClick.state, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 100,
    clientY: 4,
  });
  assert.deepEqual(webkitDelayed.effects, []);

  // 2. Even if the real mouse click was pressed and released at the exact same coordinates (100, 4),
  // its observed mouse pointerdown + pointerup distinguishes it from WebKit's synthetic touch click.
  let sameSpot = createScreenPointerState();
  sameSpot = screenPointerDown(
    sameSpot,
    down({
      pointerId: 0,
      pointerType: "touch",
      button: 0,
      isPrimary: true,
      clientX: 100,
      clientY: 4,
      titleBarPoint: { x: 100, y: 4 },
    }),
    c,
  ).state;
  sameSpot = screenPointerLongPressTimeout(sameSpot, 1, true).state;
  sameSpot = screenPointerDown(
    sameSpot,
    down({ pointerId: 1, pointerType: "mouse", button: 0, clientX: 100, clientY: 4 }),
    c,
  ).state;
  sameSpot = screenPointerUp(sameSpot, { pointerId: 0, button: 0, clientX: 100, clientY: 4 }).state;
  sameSpot = screenPointerUp(sameSpot, { pointerId: 1, button: 0, clientX: 100, clientY: 4 }).state;
  const sameSpotMouseClick = screenPointerClick(sameSpot, {
    pointerId: 1,
    pointerType: "mouse",
    button: 0,
    clientX: 100,
    clientY: 4,
  });
  assert.deepEqual(sameSpotMouseClick.effects, [
    { type: "tap", pointerType: "mouse", button: 0, clientX: 100, clientY: 4 },
  ]);
});
