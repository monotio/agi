import assert from "node:assert/strict";
import { test } from "node:test";
import { ref } from "vue";
import {
  fullscreenViewportLayout,
  nextViewportLayout,
  stageScreenWidth,
} from "../src/play/viewportLayout.ts";

test("a keyboard shrinks the visible height but not the layout height", () => {
  const open = nextViewportLayout(nextViewportLayout(null, 390, 844), 390, 480);
  assert.deepEqual(open, { width: 390, height: 844, keyboard: true });
  const closed = nextViewportLayout(open, 390, 844);
  assert.deepEqual(closed, { width: 390, height: 844, keyboard: false });
});

test("exiting fullscreen at 1440×1000 followed by resize to 1440×850 shrinks layout height cleanly", () => {
  const windowed = nextViewportLayout(null, 1440, 850, { virtualKeyboard: false });
  const entered = nextViewportLayout(
    fullscreenViewportLayout(windowed, true, 1440, 850),
    1440,
    1000,
    { virtualKeyboard: false },
  );
  assert.deepEqual(entered, {
    width: 1440,
    height: 1000,
    keyboard: false,
    preFullscreenHeight: 850,
  });

  // fullscreenchange fires while window.innerHeight is still 1000, before browser chrome returns.
  const exitEvent = fullscreenViewportLayout(entered, false, 1440, 1000);
  const settled = nextViewportLayout(exitEvent, 1440, 850);
  assert.deepEqual(settled, { width: 1440, height: 850, keyboard: false });

  // Touch layouts exiting fullscreen also accept the post-exit bar shrink and still guard a later phone keyboard.
  const phoneFs = fullscreenViewportLayout(nextViewportLayout(null, 390, 844), true, 390, 915);
  const phoneExit = fullscreenViewportLayout(phoneFs, false, 390, 915);
  const phoneRestored = nextViewportLayout(phoneExit, 390, 844);
  assert.deepEqual(phoneRestored, { width: 390, height: 844, keyboard: false });
  const phoneKeyboard = nextViewportLayout(phoneRestored, 390, 480);
  assert.deepEqual(phoneKeyboard, { width: 390, height: 844, keyboard: true });
});

test("same-size fullscreen enter and exit on a phone never arms exitingFullscreen for a later keyboard", () => {
  // (a) 390×844 -> fullscreen 390×844 -> exit 390×844 -> keyboard 390×300 keeps portrait height 844 and keyboard: true.
  const initial = nextViewportLayout(null, 390, 844, { virtualKeyboard: true });
  const entered = fullscreenViewportLayout(initial, true, 390, 844);
  const exited = fullscreenViewportLayout(entered, false, 390, 844);
  const keyboardOpen = nextViewportLayout(exited, 390, 300, { virtualKeyboard: true });
  assert.deepEqual(keyboardOpen, { width: 390, height: 844, keyboard: true });

  // An unchanged resize immediately after fullscreen exit retains preFullscreenHeight
  // until the chrome-restore drop arrives, while still detecting a keyboard if one opens.
  const tallerFs = fullscreenViewportLayout(initial, true, 390, 915);
  const armedExit = fullscreenViewportLayout(tallerFs, false, 390, 915);
  const unchangedAfterExit = nextViewportLayout(armedExit, 390, 915, { virtualKeyboard: true });
  assert.equal(unchangedAfterExit.exitingFullscreen, true);
  assert.deepEqual(nextViewportLayout(unchangedAfterExit, 390, 300, { virtualKeyboard: true }), {
    width: 390,
    height: 844,
    keyboard: true,
  });

  // Width change after an armed fullscreen exit disarms exitingFullscreen cleanly.
  const rotated = nextViewportLayout(armedExit, 844, 390, { virtualKeyboard: true });
  assert.deepEqual(rotated, { width: 844, height: 390, keyboard: false });

  // (b) 1440×850 -> fullscreen 1440×1000 -> exit at 1440×1000 -> resize to 1440×850 still lowers height to 850.
  const desktopInitial = nextViewportLayout(null, 1440, 850);
  const desktopFs = nextViewportLayout(
    fullscreenViewportLayout(desktopInitial, true, 1440, 850),
    1440,
    1000,
  );
  const desktopExit = fullscreenViewportLayout(desktopFs, false, 1440, 1000);
  const desktopSettled = nextViewportLayout(desktopExit, 1440, 850);
  assert.deepEqual(desktopSettled, { width: 1440, height: 850, keyboard: false });

  // (c) Through a Vue ref proxy (as App.vue holds viewport), entering fullscreen
  // from 390×640 to 390×810, exiting at 390×810, receiving an unchanged 390×810
  // resize notification and a multi-step chrome restore (810 → 800 → 640) must
  // keep preFullscreenHeight until height settles at 640 with keyboard: false.
  const phoneRef = ref(nextViewportLayout(null, 390, 640, { virtualKeyboard: true }));
  phoneRef.value = fullscreenViewportLayout(phoneRef.value, true, 390, 640);
  phoneRef.value = nextViewportLayout(phoneRef.value, 390, 810, { virtualKeyboard: true });
  phoneRef.value = fullscreenViewportLayout(phoneRef.value, false, 390, 810);
  assert.equal(phoneRef.value.exitingFullscreen, true);
  phoneRef.value = nextViewportLayout(phoneRef.value, 390, 810, { virtualKeyboard: true });
  assert.equal(phoneRef.value.exitingFullscreen, true);
  phoneRef.value = nextViewportLayout(phoneRef.value, 390, 800, { virtualKeyboard: true });
  assert.equal(phoneRef.value.exitingFullscreen, true);
  assert.equal(phoneRef.value.height, 800);
  assert.equal(phoneRef.value.keyboard, false);
  phoneRef.value = nextViewportLayout(phoneRef.value, 390, 640, { virtualKeyboard: true });
  assert.equal(phoneRef.value.exitingFullscreen, undefined);
  assert.equal(phoneRef.value.width, 390);
  assert.equal(phoneRef.value.height, 640);
  assert.equal(phoneRef.value.keyboard, false);
});

test("browser chrome settling is not a keyboard, and the taller height wins", () => {
  const collapsed = nextViewportLayout(nextViewportLayout(null, 390, 780), 390, 844);
  assert.deepEqual(collapsed, { width: 390, height: 844, keyboard: false });
  assert.equal(nextViewportLayout(collapsed, 390, 790).keyboard, false);
});

test("a width change (rotation) starts over from the visible height", () => {
  const portrait = nextViewportLayout(null, 390, 844);
  assert.deepEqual(nextViewportLayout(portrait, 844, 390), {
    width: 844,
    height: 390,
    keyboard: false,
  });
});

test("the desktop stage fills the available width or height at the selected aspect", () => {
  assert.equal(stageScreenWidth(1440, 800, 1.6), 1280);
  assert.equal(stageScreenWidth(1000, 800, 1.6), 1000);
  assert.equal(stageScreenWidth(706, 668, 1.6), 706);
  assert.equal(stageScreenWidth(780, 800, 1.6), 780);
  assert.equal(stageScreenWidth(1440, 799, 1.6), 1278);
  assert.equal(stageScreenWidth(1440, 800, 4 / 3), 1066);
  assert.equal(stageScreenWidth(1440, 960, 4 / 3), 1280);
  assert.equal(stageScreenWidth(780, 800, 4 / 3), 780);
});

test("a stage too small for 2× fits fluidly instead of shrinking to 1×", () => {
  assert.equal(stageScreenWidth(600, 800, 1.6), 600);
  assert.equal(stageScreenWidth(900, 300, 1.6), 480);
  assert.equal(stageScreenWidth(-10, 400, 1.6), 0);
  assert.equal(stageScreenWidth(400, -10, 1.6), 0);
});
