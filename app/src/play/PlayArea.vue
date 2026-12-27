<script setup lang="ts">
import { frameTask, pointerFrame } from "../ui/frameTask.ts";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  onWatcherCleanup,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { submitBrowserLine } from "../worker/workerProtocol.ts";
import { layoutDragging } from "./layoutDrag.ts";
import { guidedPlacement } from "./guidedPlacement.ts";
import { gameRoomMenu } from "./roomActionMenu.ts";
import {
  connectedGamepad,
  createGamepadPoll,
  nativeGameKey,
  PAGE_CONTROLS,
} from "./useGameKeys.ts";

import TouchControls from "./TouchControls.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { usePresentation } from "./usePresentation.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import { crtFramePixel, crtFramePoint } from "../three/crtAmount.ts";
import { displayAspect, stageScreenWidth } from "./viewportLayout.ts";
import UiButton from "../ui/UiButton.vue";
import { FRAME_HEIGHT, FRAME_WIDTH } from "../render/composite.ts";
import { amigaPointerCursor } from "./amigaPointer.ts";
import GameStoppedNote from "./GameStoppedNote.vue";
import type { ModalKind } from "../engine/useEngine.ts";
import { modalWaitsOnClock } from "../engine/useEngineTypes.ts";
import { movementDirection, touchKeyLabels } from "./gameControls.ts";
import { CHORD_WINDOW_MS, createMovementDriver } from "./movementChordMachine.ts";
import { useArrowDiagonals } from "../settings/arrowDiagonals.ts";
import {
  TITLE_BAR_BOTTOM,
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
  type ScreenPointerEffect,
} from "./screenPointerMachine.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import {
  AGI_KEY,
  DIRECTION_KEYS,
  normalizeKeyWord,
  translatePlatformKey,
  type JoystickSample,
} from "../../../src/runtime/keys.ts";
import { pcClickWalks, useClickWalk } from "../settings/clickWalk.ts";

const props = defineProps<{
  touchControls: boolean;
  crtAmount: number;
  originalAspect: boolean;
  /** Create's Inspect tab hosts the inspector's controls: no floating dock. */
  inspectorDocked?: boolean;
}>();

const DebugDock = defineAsyncComponent(() => import("../inspector/DebugDock.vue"));
const GuidedPlacement = defineAsyncComponent(() => import("./GuidedPlacement.vue"));
const InspectorOverlay = defineAsyncComponent(() => import("../inspector/InspectorOverlay.vue"));
const TransportBar = defineAsyncComponent(() => import("../history/TransportBar.vue"));

const engine = useEngineApi();
const clickWalk = useClickWalk();
const {
  state,
  resumeAudio,
  advanceDialog,
  resumeWalkthrough,
  dismissModal,
  dismissPcModal,
  sendEdit,
  sendDirection,
  sendKey,
  sendClick,
  sendMenu,
  sendJoystick,
  submitPrompt,
} = engine;
const presentation = usePresentation();
const { gpuBackend, debugOpen, debugViewMode, splitAt } = presentation;
const bridge = useShellBridge();
const agentBlocksGame = computed(
  () =>
    (state.roomGeneration !== null &&
      !state.roomGeneration.waitsForGame &&
      (state.roomGeneration.busy ||
        !!state.roomGeneration.error ||
        engine.roomMap.currentRoom.value !== state.roomGeneration.room)) ||
    (state.powerUp.open && !props.inspectorDocked),
);
const inputDisabled = computed(
  () =>
    state.otherTab ||
    agentBlocksGame.value ||
    state.historyView.active ||
    (!state.inputReady && !state.walkthrough.active),
);

/** The DOM input is the keyboard capture; its text lives on the engine's input row. */
const inputEl = useTemplateRef("inputEl");
/**
 * Whether keys reach the game: its input has focus, or in Play the page
 * itself does (useGameKeys). Every page control keeps its own keys. The
 * stage and the strip show the answer.
 */
const gameFocused = ref(false);
const keyHelpOpen = ref(false);
const keyHelpPinned = ref(false);
const keyHelpEl = useTemplateRef("keyHelpEl");
function closeKeyHelp(): void {
  keyHelpOpen.value = false;
  keyHelpPinned.value = false;
}
function onHelpEscape(ev: KeyboardEvent): void {
  if (ev.key === "Escape" && keyHelpOpen.value) {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    closeKeyHelp();
  }
}
function onHelpOutside(ev: PointerEvent): void {
  if (ev.target instanceof Node && !keyHelpEl.value?.contains(ev.target)) closeKeyHelp();
}
function toggleKeyHelp(): void {
  keyHelpPinned.value = !keyHelpPinned.value;
  keyHelpOpen.value = keyHelpPinned.value;
}
function gameOwnsKeyboard(active: Element | null): boolean {
  return (
    document.hasFocus() &&
    (active === inputEl.value || (!props.inspectorDocked && !active?.closest(PAGE_CONTROLS)))
  );
}
function readKeyboard(): void {
  const active = document.activeElement;
  if (
    active instanceof Element &&
    active !== inputEl.value &&
    active.closest(PAGE_CONTROLS) &&
    !keyHelpEl.value?.contains(active)
  )
    closeKeyHelp();
  gameFocused.value = gameOwnsKeyboard(active);
}
let focusMoveTimer: ReturnType<typeof setTimeout> | null = null;
function clearFocusMoveTimer(): void {
  if (focusMoveTimer !== null) {
    clearTimeout(focusMoveTimer);
    focusMoveTimer = null;
  }
}
/** Focus moves out of one element before it lands on the next; read after both. */
function onFocusMove(): void {
  clearFocusMoveTimer();
  focusMoveTimer = setTimeout(() => {
    focusMoveTimer = null;
    readKeyboard();
  }, 0);
}
let gamepadTimer: ReturnType<typeof setInterval> | null = null;
let gamepadDiscoveryTimer: ReturnType<typeof setInterval> | null = null;
/** The last sample posted; the worker hears only changes, never a 60 Hz stream. */
let gamepadSent = "null";
function postGamepad(sample: JoystickSample | null): void {
  const text = JSON.stringify(sample);
  if (text === gamepadSent) return;
  gamepadSent = text;
  sendJoystick(sample);
}
function releaseGamepad(): void {
  gamepadSent = "null";
  sendJoystick(null);
}
function releaseWindowInput(): void {
  releaseGamepad();
  resetScreenPointer();
  releaseTouchMovement();
}
/**
 * The pad follows the keyboard's owner (useGameKeys): while a page control,
 * sheet or dialog holds the keyboard the game's held input releases, and it
 * resumes when the game takes the page back.
 */
const pollGamepad = createGamepadPoll({
  gameOwnsPad: () =>
    state.phase === "running" &&
    !document.hidden &&
    document.hasFocus() &&
    gameFocused.value &&
    state.inputReady &&
    !state.paused &&
    !agentBlocksGame.value &&
    !state.walkthrough.active &&
    !state.historyView.active,
  sample: connectedGamepad,
  send: postGamepad,
  prompt: () => state.prompt !== null,
  promptKey: onVirtualKey,
  presentation: () => screenPresentation.value,
});
function startGamepadPolling(): void {
  if (gamepadTimer === null)
    gamepadTimer = setInterval(() => {
      if (!connectedGamepad()) {
        stopGamepadPolling();
        return;
      }
      pollGamepad();
    }, 1000 / 60);
}
function stopGamepadPolling(): void {
  if (gamepadTimer === null) return;
  clearInterval(gamepadTimer);
  gamepadTimer = null;
  if (gamepadSent !== "null") releaseGamepad();
}
function updateGamepadPolling(): void {
  if (connectedGamepad()) startGamepadPolling();
  else stopGamepadPolling();
}
watch(
  () =>
    state.paused ||
    agentBlocksGame.value ||
    state.historyView.active ||
    state.walkthrough.active ||
    !gameFocused.value,
  (blocked) => {
    if (blocked) releaseGamepad();
  },
);

onMounted(() => {
  document.addEventListener("keydown", onHelpEscape, true);
  document.addEventListener("pointerdown", onHelpOutside);
  document.addEventListener("focusin", onFocusMove);
  document.addEventListener("focusout", onFocusMove);
  window.addEventListener("focus", onFocusMove);
  window.addEventListener("blur", onFocusMove);
  window.addEventListener("blur", releaseWindowInput);
  document.addEventListener("visibilitychange", releaseWindowInput);
  window.addEventListener("pointerup", onWindowPointerEnd);
  window.addEventListener("pointercancel", onWindowPointerEnd);
  window.addEventListener("gamepadconnected", updateGamepadPolling);
  window.addEventListener("gamepaddisconnected", updateGamepadPolling);
  updateGamepadPolling();
  // Browsers can reveal a pad in navigator.getGamepads() on first button press
  // without firing gamepadconnected; check cheaply until 60 Hz polling starts.
  gamepadDiscoveryTimer = setInterval(() => {
    if (gamepadTimer === null && connectedGamepad()) startGamepadPolling();
  }, 250);
  readKeyboard();
});
onBeforeUnmount(() => {
  clearFocusMoveTimer();
  movementDriver.dispose();
  releaseWindowInput();
  clearLongPressTimer();
  screenMoveTask.cancel();
  // The next game screen mounts its own canvas and stage.
  presentation.closeScreen();
  window.removeEventListener("blur", releaseWindowInput);
  document.removeEventListener("visibilitychange", releaseWindowInput);
  window.removeEventListener("pointerup", onWindowPointerEnd);
  window.removeEventListener("pointercancel", onWindowPointerEnd);
  window.removeEventListener("gamepadconnected", updateGamepadPolling);
  window.removeEventListener("gamepaddisconnected", updateGamepadPolling);
  if (gamepadDiscoveryTimer !== null) {
    clearInterval(gamepadDiscoveryTimer);
    gamepadDiscoveryTimer = null;
  }
  stopGamepadPolling();
  if (bridge.focusGameInput === focusGameInputBridge) bridge.focusGameInput = () => {};
  if (bridge.fillGameInput === fillGameInputBridge) bridge.fillGameInput = () => {};
  document.removeEventListener("keydown", onHelpEscape, true);
  document.removeEventListener("pointerdown", onHelpOutside);
  document.removeEventListener("focusin", onFocusMove);
  document.removeEventListener("focusout", onFocusMove);
  window.removeEventListener("focus", onFocusMove);
  window.removeEventListener("blur", onFocusMove);
});
watch(
  () => props.inspectorDocked,
  () => {
    releaseTouchMovement();
    readKeyboard();
  },
);
watch(
  [gameFocused, () => props.inspectorDocked, () => props.touchControls, () => state.phase],
  ([focused, creating, touch, phase]) =>
    presentation.setAttention(focused, !focused && !creating && !touch && phase === "running"),
  { immediate: true },
);
const screenEl = useTemplateRef("screenEl");
const rootEl = useTemplateRef("rootEl");
const stageEl = useTemplateRef("stageEl");
const fullscreenLabel = computed(() =>
  bridge.fullscreen.value ? "Exit full screen" : "Full screen",
);

/**
 * The desktop stage, in Play and in Create's centre column, fits the screen to
 * the largest aspect-correct fit (viewportLayout.ts). Touch layouts keep the
 * phone rules in app.css, which size the screen from the viewport instead.
 */
const stageBox = ref<{ width: number; height: number }>();
watch(stageEl, (el) => {
  if (!el) return;
  const observer = new ResizeObserver(([entry]) => {
    if (entry && !layoutDragging.value)
      stageBox.value = { width: entry.contentRect.width, height: entry.contentRect.height };
  });
  observer.observe(el);
  onWatcherCleanup(() => observer.disconnect());
});
watch(layoutDragging, (dragging) => {
  const el = stageEl.value;
  if (!dragging && el) stageBox.value = { width: el.clientWidth, height: el.clientHeight };
});
/** Flat presentation (CRT Off or 2D fallback) outlines `.screen` instead of lighting CRT glass. */
const flatScreen = computed(() => !gpuBackend.value || props.crtAmount <= 0);
const stageStyle = computed(() => {
  const box = stageBox.value;
  if (props.touchControls || !box || box.width <= 0 || box.height <= 0) return undefined;
  const ratio = displayAspect(state.profile, state.amigaRegion, props.originalAspect);
  return { "--game-width": `${stageScreenWidth(box.width, box.height, ratio)}px` };
});
/**
 * The Amiga interpreter shows its own arrow pointer over the game; the
 * browser's cursor takes that shape over the screen, scaled like the
 * frame's pixels in each direction (docs/fidelity.md "Amiga screen, font
 * and pointer"). It is browser chrome: exported and composed frames carry
 * no pointer.
 */
/**
 * shake.screen moves the whole display by the engine's step offset in frame
 * pixels; the screen clips it and shows black where nothing is drawn
 * (src/runtime/shake.ts). The IIgs shake recolours instead of moving.
 */
const shakeSurfaceStyle = computed(() => {
  const shake = state.shake;
  if (shake === null || (shake.dx === 0 && shake.dy === 0)) return undefined;
  return {
    transform: `translate(${(shake.dx / FRAME_WIDTH) * 100}%, ${(shake.dy / FRAME_HEIGHT) * 100}%)`,
  };
});
watch(
  () => state.shake?.palette ?? null,
  (palette) => presentation.setPaletteOverride(palette),
);

const screenCursor = computed(() => {
  const profile = state.profile;
  if (profile === null || !Object.hasOwn(PROFILES, profile)) return undefined;
  if (PROFILES[profile as ProfileId].presentation !== "amiga") return undefined;
  const width = parseFloat(stageStyle.value?.["--game-width"] ?? "");
  const ratio = displayAspect(state.profile, state.amigaRegion, props.originalAspect);
  const sx = width > 0 ? width / FRAME_WIDTH : 3;
  const sy = width > 0 ? width / ratio / FRAME_HEIGHT : 3;
  return amigaPointerCursor(sx, sy);
});
const inputLine = ref("");
const promptLine = ref("");
const composing = ref(false);
// v-model preserves the native IME draft across renders. Keep its buffer
// separate from the engine line so onInputEdit can compare the previous text.
const nativeInput = ref("");
watch(
  [inputLine, promptLine, () => state.prompt],
  () => {
    nativeInput.value = state.prompt ? promptLine.value : inputLine.value;
  },
  { flush: "sync" },
);

function bindCanvas(el: unknown): void {
  presentation.canvasEl.value = el instanceof HTMLCanvasElement ? el : undefined;
}
function bindGpuCanvas(el: unknown): void {
  presentation.gpuCanvasEl.value = el instanceof HTMLCanvasElement ? el : undefined;
}

watch(
  () => state.phase,
  (phase) => {
    if (phase === "running" && !props.touchControls) {
      nextTick(() => {
        claimGameFocus();
      });
    }
  },
);
watch(
  () => state.gameEdit,
  (edit) => {
    if (edit) inputLine.value = edit.text;
  },
);

/**
 * Escape opens a menu only when the game binds it (the template's
 * set.key(27,0,c) → menu.input) and has submitted a menu; the key help names
 * it only then. A menu shows up as the menu items of its keyed bindings.
 */
const escOpensMenu = computed(
  () =>
    state.controls.some((control) => control.key === AGI_KEY.ESCAPE) &&
    state.controls.some((control) => control.menuItems.length > 0),
);
/** Captions for the touch key panel: what this game does with each key. */
const touchKeyCaptions = computed(() =>
  touchKeyLabels(state.controls, { escOpensMenu: escOpensMenu.value }),
);
const hasKeyPrompt = computed(() =>
  state.rows.some((r) => r.toLowerCase().includes("press any key")),
);
/**
 * The keys that satisfy have.key for this screen. A key the script maps to a
 * controller (set.key) reaches a once-per-cycle poll as that controller, not
 * as a raw key — Enter on the demo pack selects a demo instead of dismissing
 * its "press any key" page (docs/fidelity.md, "Script key mappings and
 * have.key").
 */
const keyPromptKeys = computed(() => {
  const mapped = new Set(state.controls.map((b) => b.key));
  return (
    [
      [AGI_KEY.ENTER, "Enter"],
      [AGI_KEY.SPACE, "Space"],
    ] as [number, string][]
  ).filter(([key]) => !mapped.has(key));
});
const keyPromptHint = computed(() => {
  const usable = keyPromptKeys.value;
  if (usable.length === 0) return "Press any key to start";
  return `Press ${usable.map(([, name]) => name).join(" / ")} to start`;
});

watch(splitAt, () => presentation.repaint());

let amigaRightClickAt = -1000;

const screenPresentation = computed(() => {
  const profile = state.profile;
  if (profile === null || !Object.hasOwn(PROFILES, profile)) return "pc";
  return PROFILES[profile as ProfileId].presentation;
});

/**
 * The Amiga menu strip (docs/fidelity.md "Original native menu dispatch"):
 * the game can open it now, so the right mouse button is Intuition's. The
 * touch and keyboard paths (a long press on the title bar, the Menu button)
 * are host access, not original behavior.
 */
const amigaMenuReady = computed(
  () =>
    screenPresentation.value === "amiga" &&
    state.menuAvailable &&
    state.phase === "running" &&
    !state.walkthrough.active &&
    !state.historyView.active &&
    !state.paused &&
    !agentBlocksGame.value &&
    !state.prompt,
);
/** The strip is open: on Amiga profiles the menu modal is always the native strip. */
const amigaMenuOpen = computed(
  () => screenPresentation.value === "amiga" && state.modal === "menu",
);
/** Clicks and taps on the Amiga save dialog select its gadgets and slot lines. */
const amigaDialogOpen = computed(
  () =>
    screenPresentation.value === "amiga" && (state.modal === "save" || state.modal === "restore"),
);

let pointerState = createScreenPointerState();
let longPressTimer: { id: number; handle: number } | null = null;
const screenMoveTask = frameTask();

const PC_MODAL_DRAG_DISTANCE = 6;
let pcModalPress: {
  pointerId: number;
  startX: number;
  startY: number;
  token: string | null;
  release: { x: number; y: number } | null;
} | null = null;
const pcModalInputReady = computed(
  () =>
    screenPresentation.value === "pc" &&
    state.phase === "running" &&
    !state.walkthrough.active &&
    !state.paused &&
    !state.prompt &&
    !inputDisabled.value,
);

function isGameCanvas(target: EventTarget | null): boolean {
  const canvas = gpuBackend.value ? presentation.gpuCanvasEl.value : presentation.canvasEl.value;
  return target === canvas;
}

function startPcModalPress(ev: PointerEvent): void {
  if (!ev.isTrusted || !ev.isPrimary || ev.pointerType !== "mouse" || ev.button !== 0) return;
  pcModalPress =
    screenPresentation.value === "pc" && state.modal !== null && isGameCanvas(ev.target)
      ? {
          pointerId: ev.pointerId,
          startX: ev.clientX,
          startY: ev.clientY,
          token:
            pcModalInputReady.value && gameOwnsKeyboard(document.activeElement)
              ? state.pcModalClickToken
              : null,
          release: null,
        }
      : null;
}

/** A cancelled modal press still owns its click if the browser emits one. */
function cancelPcModalPress(pointerId = pcModalPress?.pointerId): void {
  if (!pcModalPress || pcModalPress.pointerId !== pointerId) return;
  pcModalPress.token = null;
  pcModalPress.release = null;
}

function trackPcModalDrag(ev: PointerEvent): void {
  if (
    pcModalPress?.pointerId === ev.pointerId &&
    Math.hypot(ev.clientX - pcModalPress.startX, ev.clientY - pcModalPress.startY) >
      PC_MODAL_DRAG_DISTANCE
  )
    cancelPcModalPress(ev.pointerId);
}

function consumePcModalClick(ev: MouseEvent): boolean {
  const press = pcModalPress;
  if (!press || ev.button !== 0) return false;
  pcModalPress = null;
  if (
    ev.isTrusted &&
    ev.detail > 0 &&
    (!(ev instanceof PointerEvent) ||
      (ev.pointerType === "mouse" && ev.pointerId === press.pointerId)) &&
    isGameCanvas(ev.target) &&
    press.release !== null &&
    Math.abs(ev.clientX - press.release.x) <= 2 &&
    Math.abs(ev.clientY - press.release.y) <= 2 &&
    pcModalInputReady.value &&
    press.token !== null &&
    press.token === state.pcModalClickToken
  )
    dismissPcModal(press.token);
  return true;
}

watch(
  [pcModalInputReady, () => state.pcModalClickToken],
  ([ready, token]) => {
    if (!ready || pcModalPress?.token !== token) cancelPcModalPress();
  },
  { flush: "sync" },
);

function clearLongPressTimer(timerId?: number): void {
  if (longPressTimer === null) return;
  if (timerId !== undefined && longPressTimer.id !== timerId) return;
  window.clearTimeout(longPressTimer.handle);
  longPressTimer = null;
}

function pointerContext(): ScreenPointerContext {
  return {
    inspectorDocked: Boolean(props.inspectorDocked),
    presentation: screenPresentation.value,
    amigaMenuReady: amigaMenuReady.value,
    amigaMenuOpen: amigaMenuOpen.value,
  };
}

/** A pointer position clamped onto the frame, as Intuition clamps its pointer to the screen edge. */
function menuPoint(clientX: number, clientY: number): { x: number; y: number } | null {
  const canvas = gpuBackend.value ? presentation.gpuCanvasEl.value : presentation.canvasEl.value;
  const rect = canvas?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  return crtFramePixel(
    (clientX - rect.left) / rect.width,
    (clientY - rect.top) / rect.height,
    gpuBackend.value ? props.crtAmount : 0,
  );
}

function applyPointerEffects(effects: readonly ScreenPointerEffect[], ev?: Event): void {
  for (const effect of effects) {
    if (effect.type === "preventDefault") {
      ev?.preventDefault();
    } else if (effect.type === "capturePointer") {
      try {
        screenEl.value?.setPointerCapture(effect.pointerId);
      } catch {
        /* No active pointer. */
      }
    } else if (effect.type === "releasePointer") {
      try {
        screenEl.value?.releasePointerCapture(effect.pointerId);
      } catch {
        /* Capture already gone. */
      }
    } else if (effect.type === "cancelMoveFrame") {
      screenMoveTask.cancel();
    } else if (effect.type === "startLongPress") {
      clearLongPressTimer();
      const timerId = effect.timerId;
      const handle = window.setTimeout(() => {
        if (longPressTimer?.id === timerId) longPressTimer = null;
        // Flush any frame-coalesced pointermove before evaluating long-press expiry.
        screenMoveTask.flush();
        const next = screenPointerLongPressTimeout(pointerState, timerId, amigaMenuReady.value);
        pointerState = next.state;
        applyPointerEffects(next.effects);
      }, effect.delayMs);
      longPressTimer = { id: timerId, handle };
    } else if (effect.type === "cancelLongPress") {
      clearLongPressTimer(effect.timerId);
    } else if (effect.type === "menuOpen") {
      sendMenu("open", effect.x, effect.y);
    } else if (effect.type === "menuOpenSticky") {
      sendMenu("open", effect.x, effect.y, true);
    } else if (effect.type === "menuRelease") {
      const point = menuPoint(effect.clientX, effect.clientY);
      sendMenu("release", point?.x ?? -1, point?.y ?? -1);
    } else if (effect.type === "menuCancel") {
      sendMenu("cancel", 0, 0);
    } else if (effect.type === "openCreateRoomMenu") {
      const room = engine.roomMap?.currentRoom.value ?? null;
      if (room !== null) gameRoomMenu.value = { x: effect.clientX, y: effect.clientY, room };
    } else if (effect.type === "clearCreateRoomMenu") {
      gameRoomMenu.value = undefined;
    } else if (effect.type === "amigaRightButton") {
      if (ev instanceof MouseEvent) onAmigaRightButton(ev);
    } else if (effect.type === "tap") {
      if (ev instanceof MouseEvent) handleScreenTap(effect, ev);
    }
  }
}

function onScreenPointerDown(ev: PointerEvent): void {
  startPcModalPress(ev);
  const ctx = pointerContext();
  const dragPoint =
    ev.button === 2 && ev.pointerType === "mouse" && !ctx.inspectorDocked && ctx.amigaMenuReady
      ? menuPoint(ev.clientX, ev.clientY)
      : null;
  let titleBarPoint: { x: number; y: number } | null = null;
  if (
    ev.button === 0 &&
    ev.pointerType !== "mouse" &&
    ev.isPrimary &&
    ctx.amigaMenuReady &&
    !ctx.amigaMenuOpen
  ) {
    const point = screenFramePoint(ev.clientX, ev.clientY);
    if (point !== null && point.y <= TITLE_BAR_BOTTOM) titleBarPoint = point;
  }
  const next = screenPointerDown(
    pointerState,
    {
      pointerId: ev.pointerId,
      pointerType: ev.pointerType,
      button: ev.button,
      isPrimary: ev.isPrimary,
      clientX: ev.clientX,
      clientY: ev.clientY,
      titleBarPoint,
      menuPoint: dragPoint,
    },
    ctx,
  );
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

function onScreenPointerMove(ev: PointerEvent): void {
  trackPcModalDrag(ev);
  presentation.onScreenPointerMove(ev);
  const role = screenPointerMoveRole(pointerState, ev.pointerId);
  if (role === "none") return;
  const { pointerId, clientX, clientY } = ev;
  screenMoveTask.schedule(() => {
    const currentRole = screenPointerMoveRole(pointerState, pointerId);
    if (currentRole === "menu-drag") {
      const point = menuPoint(clientX, clientY);
      if (point) sendMenu("move", point.x, point.y);
    } else if (currentRole === "long-press") {
      const point = screenFramePoint(clientX, clientY);
      const next = screenPointerLongPressMoved(
        pointerState,
        pointerId,
        point !== null && point.y <= TITLE_BAR_BOTTOM,
      );
      pointerState = next.state;
      applyPointerEffects(next.effects);
    }
  });
}

function onScreenPointerUp(ev: PointerEvent): void {
  trackPcModalDrag(ev);
  if (
    pcModalPress?.pointerId === ev.pointerId &&
    ev.isTrusted &&
    ev.isPrimary &&
    ev.pointerType === "mouse" &&
    ev.button === 0 &&
    isGameCanvas(ev.target)
  )
    pcModalPress.release = { x: ev.clientX, y: ev.clientY };
  const next = screenPointerUp(pointerState, {
    pointerId: ev.pointerId,
    button: ev.button,
    clientX: ev.clientX,
    clientY: ev.clientY,
  });
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

function onScreenPointerCancel(ev: PointerEvent): void {
  cancelPcModalPress(ev.pointerId);
  const next = screenPointerCancel(pointerState, ev.pointerId);
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

function onScreenPointerLostCapture(ev: PointerEvent): void {
  if (pcModalPress?.release === null) cancelPcModalPress(ev.pointerId);
  const next = screenPointerLostCapture(pointerState, ev.pointerId);
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

/** Retire an uncaptured active pointer whose release or cancel landed outside `.screen`. */
function onWindowPointerEnd(ev: PointerEvent): void {
  if (ev.type === "pointercancel" || pcModalPress?.release === null)
    cancelPcModalPress(ev.pointerId);
  if (pointerState.active === null || pointerState.active.pointerId !== ev.pointerId) return;
  const next = screenPointerCancel(pointerState, ev.pointerId);
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

function resetScreenPointer(): void {
  cancelPcModalPress();
  const next = screenPointerCancel(pointerState);
  pointerState = next.state;
  applyPointerEffects(next.effects);
}

// A mode switch under a held button ends the gesture its old owner started.
watch(
  () => props.inspectorDocked,
  (docked) => {
    cancelPcModalPress();
    const next = screenPointerModeChange(pointerState, Boolean(docked));
    pointerState = next.state;
    applyPointerEffects(next.effects);
  },
);

/** The touch Menu button: open the strip without a button and keep it open. */
function onTouchMenu(): void {
  resumeAudio();
  if (!amigaMenuReady.value) return;
  sendMenu("open", -1, -1, true);
}

/** Right-click offers the current room's actions while Create is on stage; Amiga Play gets its right button. */
function onScreenContextMenu(ev: MouseEvent): void {
  const next = screenPointerContextMenu(
    pointerState,
    { button: ev.button, clientX: ev.clientX, clientY: ev.clientY },
    pointerContext(),
  );
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

/**
 * The Amiga right mouse button (docs/fidelity.md "Original click-to-walk"):
 * a double click outside text windows posts 0x0401. Native menus on the
 * right button belong here too.
 */
function onAmigaRightButton(ev: MouseEvent): void {
  if (
    state.phase !== "running" ||
    state.walkthrough.active ||
    state.historyView.active ||
    state.paused ||
    agentBlocksGame.value ||
    state.modal !== null ||
    state.prompt
  )
    return;
  ev.preventDefault();
  const now = performance.now();
  if (now - amigaRightClickAt <= 500) {
    amigaRightClickAt = -1000;
    sendKey(0x0401, undefined, true);
  } else {
    amigaRightClickAt = now;
  }
}

function onScreenClick(ev: MouseEvent): void {
  resumeAudio();
  const pointerEv = ev as MouseEvent & { pointerId?: number; pointerType?: string };
  const next = screenPointerClick(pointerState, {
    button: ev.button,
    clientX: ev.clientX,
    clientY: ev.clientY,
    pointerId: typeof pointerEv.pointerId === "number" ? pointerEv.pointerId : undefined,
    pointerType: typeof pointerEv.pointerType === "string" ? pointerEv.pointerType : undefined,
  });
  pointerState = next.state;
  applyPointerEffects(next.effects, ev);
}

function handleScreenTap(
  tap: { pointerType: string; button: number; clientX: number; clientY: number },
  ev: MouseEvent,
): void {
  if (state.phase !== "running") return;
  // The tape is a recording — screen clicks can't interact with it.
  if (state.historyView.active) return;
  if (amigaMenuOpen.value && tap.button === 0 && !state.walkthrough.active) {
    const point = screenFramePoint(tap.clientX, tap.clientY);
    if (point) sendMenu("tap", point.x, point.y);
    return;
  }
  if (state.walkthrough.active) {
    if (advanceDialog()) return;
    if (state.walkthrough.status === "paused") {
      resumeWalkthrough();
      return;
    }
  }
  if (state.prompt) {
    // The Amiga describe window's Cancel gadget stays clickable under the
    // description prompt; the worker decides whether the click hit it.
    if (amigaDialogOpen.value && state.prompt.kind === "saveDescription")
      sendScreenClick(tap.clientX, tap.clientY);
    inputEl.value?.focus({ preventScroll: true });
    return;
  }
  // Touch and pen can advance title screens and acknowledge message windows
  // without a keyboard. Hybrid laptops also report a coarse pointer, so a
  // hardware mouse click still takes the separate mouse path.
  if (tap.pointerType !== "mouse") {
    if (state.modal !== null) {
      // The tap's screen pixel lets the worker select an Amiga confirmation
      // gadget (Restart / Cancel, Quit / Continue) under it, or a save
      // dialog's OK / Cancel gadget or slot line.
      if (amigaDialogOpen.value) sendScreenClick(tap.clientX, tap.clientY);
      else if (props.touchControls && state.modal !== "save" && state.modal !== "restore")
        dismissModal(screenFramePoint(tap.clientX, tap.clientY) ?? undefined);
      if (!props.touchControls) inputEl.value?.focus({ preventScroll: true });
      return;
    }
    if (
      screenClickMove.value !== "none" &&
      state.inputEnabled &&
      !state.waitingForKey &&
      !state.textMode &&
      !hasKeyPrompt.value
    ) {
      sendScreenClick(tap.clientX, tap.clientY);
      if (!props.touchControls) inputEl.value?.focus({ preventScroll: true });
      return;
    }
    if (screenClickWalks()) {
      sendScreenWalkClick(tap.clientX, tap.clientY);
      if (!props.touchControls) inputEl.value?.focus({ preventScroll: true });
      return;
    }
    if (props.touchControls) {
      // A tap is Enter, which wakes have.key() on title screens and prompts —
      // or, on a "press any key" screen whose script maps Enter, the key the
      // hint names instead.
      sendKey(hasKeyPrompt.value ? (keyPromptKeys.value[0]?.[0] ?? AGI_KEY.ENTER) : AGI_KEY.ENTER);
      return;
    }
    inputEl.value?.focus({ preventScroll: true });
    return;
  }
  // A mouse click is also pointer input on Amiga and IIgs profiles, and walks
  // the hero on PC profiles with Click to walk on.
  if (!consumePcModalClick(ev)) {
    if (screenClickWalks()) sendScreenWalkClick(tap.clientX, tap.clientY);
    else sendScreenClick(tap.clientX, tap.clientY);
  }
  inputEl.value?.focus({ preventScroll: true });
}

/**
 * Settings → Advanced… → Click to walk: in a PC game, a click or tap on the
 * picture during play walks the hero to that spot (README, "Click to walk").
 */
function screenClickWalks(): boolean {
  return pcClickWalks(
    {
      clickMove: screenClickMove.value,
      pcClickWalkReady: state.pcClickWalkReady,
      modalOpen: state.modal !== null,
      inputEnabled: state.inputEnabled,
      waitingForKey: state.waitingForKey,
      textMode: state.textMode,
      keyPrompt: hasKeyPrompt.value,
    },
    clickWalk.enabled.value,
  );
}

/** The live game's click-move mode; PC profiles and unknown ids ignore clicks. */
const screenClickMove = computed(() => {
  const profile = state.profile;
  if (profile === null || !Object.hasOwn(PROFILES, profile)) return "none";
  return PROFILES[profile as ProfileId].clickMove;
});

/**
 * Map a pointer event on the visible surface into the 320x200 frame's
 * pixels. The canvas fills `.screen`'s content box (its 2px border stays
 * outside the frame), so the canvas rect is the exact map.
 */
function screenFramePoint(clientX: number, clientY: number): { x: number; y: number } | null {
  const canvas = gpuBackend.value ? presentation.gpuCanvasEl.value : presentation.canvasEl.value;
  const rect = canvas?.getBoundingClientRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return null;
  const point = crtFramePoint(
    (clientX - rect.left) / rect.width,
    (clientY - rect.top) / rect.height,
    gpuBackend.value ? props.crtAmount : 0,
  );
  return point ? { x: Math.floor(point.x), y: Math.floor(point.y) } : null;
}

/**
 * Click-to-walk, open message/object windows, and the gadgets of an Amiga
 * confirmation window: the worker's engine decides what a click on an open
 * window or screen means (a gadget or window hit under it, or click-to-walk).
 */
function sendScreenClick(clientX: number, clientY: number): void {
  if (screenPresentation.value === "pc") return;
  if (state.walkthrough.active || state.paused || agentBlocksGame.value) return;
  if (
    state.modal !== null &&
    state.modal !== "print" &&
    state.modal !== "showObj" &&
    state.modal !== "showPri" &&
    !amigaDialogOpen.value
  )
    return;
  const point = screenFramePoint(clientX, clientY);
  if (point) sendClick(point.x, point.y);
}

/** A click or tap that walks the hero in a PC game with Click to walk on. */
function sendScreenWalkClick(clientX: number, clientY: number): void {
  if (state.walkthrough.active || state.paused || agentBlocksGame.value) return;
  const point = screenFramePoint(clientX, clientY);
  if (point) sendClick(point.x, point.y);
}

let pendingInputFocus: Element | null | undefined;
function focusInput(): void {
  pendingInputFocus = undefined;
  if (!inputEl.value || inputDisabled.value) {
    pendingInputFocus = document.activeElement;
    return;
  }
  inputEl.value.focus({ preventScroll: true });
}
// A room launch can disable the input while the focus command is being served.
// Finish that request when it enables, provided the player kept the chosen focus.
watch(
  [inputEl, inputDisabled],
  () => {
    if (pendingInputFocus === undefined || !inputEl.value || inputDisabled.value) return;
    const origin = pendingInputFocus;
    pendingInputFocus = undefined;
    if (document.activeElement === origin) focusInput();
  },
  { flush: "post" },
);

/** A late-loaded surface respects the control the player already chose. */
function claimGameFocus(): void {
  if (document.activeElement === document.body) focusInput();
}
function focusGameInputBridge(): void {
  void nextTick(focusInput);
}
function fillGameInputBridge(command: string): void {
  inputLine.value = command;
  sendEdit(command);
  void nextTick(focusInput);
}

function triggerKey(code: number): void {
  resumeAudio();
  bridge.closeNavMenus();
  movementDriver.flushPending();
  sendKey(code);
  if (!props.touchControls) inputEl.value?.focus({ preventScroll: true });
}

/**
 * Blocking get.string / get.num prompt: the engine drew the prompt and is
 * blocked in the worker, so the live edit is echoed here, straight into a
 * copy of the last frame's text cells after the prompt, with the cursor
 * glyph — still on the CRT, never in the DOM.
 */
watch(
  () => state.prompt,
  () => {
    promptLine.value = "";
    echoPrompt();
  },
  { immediate: true },
);
watch([() => state.walkthrough.seeking, () => state.historyView.active], echoPrompt);

function handlePromptType(text: string): void {
  promptLine.value = text;
  echoPrompt();
}

function echoPrompt(): void {
  const prompt = state.walkthrough.seeking || state.historyView.active ? null : state.prompt;
  presentation.presentPrompt(prompt, promptLine.value);
}

function onPromptKey(ev: KeyboardEvent): void {
  if (translatePlatformKey(ev, state.profile) === 0xff00) {
    ev.preventDefault();
    sendKey(0xff00);
    return;
  }
  const prompt = state.prompt!;
  // Native input/composition events own editable text, including Android IMEs.
  if (ev.target === inputEl.value && ev.key !== "Enter" && ev.key !== "Escape") return;
  ev.preventDefault();
  if (ev.key === "Escape") {
    submitPrompt("", true);
  } else if (ev.key === "Enter") {
    submitPrompt(promptLine.value);
  } else if (ev.key === "Backspace") {
    promptLine.value = promptLine.value.slice(0, -1);
    echoPrompt();
  } else if (ev.key.length === 1 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
    if (prompt.kind === "getnum" && !/[0-9]/.test(ev.key)) return;
    if (promptLine.value.length >= prompt.maxLen) return;
    promptLine.value += ev.key;
    echoPrompt();
  }
}

/** Keys while an engine modal (print window, inventory, menu…) is open. */
function onModalKey(ev: KeyboardEvent): void {
  // The queue classifies native direction words; every other key remains a
  // raw modal key, including function keys on a bare inventory wait.
  const code = nativeGameKey(ev, state.profile, state.controls);
  if (code === undefined) return;
  ev.preventDefault();
  sendKey(code);
}

function onInputEdit(event: Event): void {
  const input = event.target as HTMLInputElement;
  if (composing.value || (event instanceof InputEvent && event.isComposing)) return;
  if (state.prompt) {
    const prompt = state.prompt;
    promptLine.value = (
      prompt.kind === "getnum" ? input.value.replace(/[^0-9]/g, "") : input.value
    ).slice(0, Math.min(39, prompt.maxLen));
    input.value = promptLine.value;
    echoPrompt();
  } else {
    // An IME may insert or replace several characters without keydown. Only
    // that inserted range is new input; the rest may be an unfinished command.
    const previous = inputLine.value;
    const next = input.value;
    let start = 0;
    while (start < previous.length && start < next.length && previous[start] === next[start])
      start++;
    let oldEnd = previous.length;
    let newEnd = next.length;
    while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === next[newEnd - 1]) {
      oldEnd--;
      newEnd--;
    }
    if (state.textMode || state.waitingForKey || state.modal !== null || !state.inputEnabled) {
      const entered =
        event instanceof InputEvent || event instanceof CompositionEvent
          ? (event.data ?? next.slice(start, newEnd))
          : next.slice(start, newEnd);
      for (const char of entered) sendKey(char.charCodeAt(0));
      // Raw-key answers do not edit the parser command that preceded them.
      nativeInput.value = previous;
      input.value = previous;
      return;
    }
    let inserted = "";
    for (const char of next.slice(start, newEnd)) {
      const code = char.charCodeAt(0);
      if (state.controls.some((binding) => binding.key === code)) sendKey(code);
      else inserted += char;
    }
    inputLine.value = next.slice(0, start) + inserted + next.slice(newEnd);
    nativeInput.value = inputLine.value;
    if (input.value !== inputLine.value) input.value = inputLine.value;
    sendEdit(inputLine.value);
  }
}

function onCompositionEnd(event: CompositionEvent): void {
  composing.value = false;
  onInputEdit(event);
}

let touchMovementActive = false;

function releaseTouchMovement(): void {
  // Match the release to its press: walking may have opened a dialog, and
  // a navigation gesture may end after that dialog has already closed.
  const wasWalking = touchMovementActive;
  touchMovementActive = false;
  if (wasWalking && state.phase === "running") sendDirection(0);
}

function onTouchDirection(dir: number): void {
  resumeAudio();
  if (dir === 0) {
    releaseTouchMovement();
    return;
  }
  if (state.phase !== "running" || agentBlocksGame.value || state.prompt) return;
  touchMovementActive = state.modal === null && !state.waitingForKey;
  if (state.waitingForKey || state.modal === "save" || state.modal === "restore")
    sendKey(DIRECTION_KEYS[dir]!);
  else sendDirection(dir);
}

function onVirtualKey(code: number): void {
  resumeAudio();
  if (state.phase !== "running" || agentBlocksGame.value || composing.value) return;
  if (code === 0xff00 && screenPresentation.value !== "pc") {
    sendKey(code);
    return;
  }
  if (state.prompt) {
    const promptCode = normalizeKeyWord(code, screenPresentation.value);
    if (promptCode === AGI_KEY.ENTER || promptCode === AGI_KEY.ESCAPE) {
      submitPrompt(
        promptCode === AGI_KEY.ESCAPE ? "" : promptLine.value,
        promptCode === AGI_KEY.ESCAPE,
      );
    } else if (promptCode === AGI_KEY.BACKSPACE) {
      promptLine.value = promptLine.value.slice(0, -1);
      echoPrompt();
    } else if (
      promptCode >= AGI_KEY.SPACE &&
      promptCode <= 126 &&
      promptLine.value.length < Math.min(39, state.prompt.maxLen)
    ) {
      const char = String.fromCharCode(promptCode);
      if (state.prompt.kind !== "getnum" || /[0-9]/.test(char)) promptLine.value += char;
      echoPrompt();
    }
    return;
  }
  const activeModal =
    state.walkthrough.active && window.__AGI_REPLAY__?.latest?.state.modalKind
      ? (window.__AGI_REPLAY__?.latest?.state.modalKind as ModalKind)
      : state.modal;
  if (
    activeModal !== null ||
    state.textMode ||
    state.waitingForKey ||
    !state.inputEnabled ||
    state.controls.some((binding) => binding.key === code)
  ) {
    sendKey(code);
  } else if (code === AGI_KEY.ENTER) submit();
  else if (code === AGI_KEY.BACKSPACE || (code >= AGI_KEY.SPACE && code <= 126)) {
    inputLine.value =
      code === AGI_KEY.BACKSPACE
        ? inputLine.value.slice(0, -1)
        : inputLine.value + String.fromCharCode(code);
    sendEdit(inputLine.value);
  } else sendKey(code);
}

const movementRunActive = computed(
  () =>
    state.phase === "running" &&
    !state.walkthrough.active &&
    !state.historyView.active &&
    !state.historyView.loading,
);
const movementInputOwned = computed(
  () =>
    movementRunActive.value &&
    gameFocused.value &&
    !state.paused &&
    !state.otherTab &&
    !agentBlocksGame.value &&
    state.modal === null &&
    state.prompt === null &&
    !state.textMode &&
    !state.waitingForKey,
);

const engineCycle = computed(() =>
  Math.max(engine.currentCycle.value, presentation.lastFrame.value?.cycle ?? 0),
);

const arrowDiagonals = useArrowDiagonals();

const movementDriver = createMovementDriver({
  isRunActive: () => movementRunActive.value,
  isRunning: () => state.phase === "running",
  isHoldToMove: () => state.holdToMove,
  chordWindowMs: () => (arrowDiagonals.enabled.value && state.modal === null ? CHORD_WINDOW_MS : 0),
  getCycle: () => engineCycle.value,
  sendDirection: (dir) => sendDirection(dir, 0),
});

watch(engineCycle, (cycle) => {
  movementDriver.notifyCycle(cycle);
});

watch(
  movementRunActive,
  (active) => {
    movementDriver.syncRunActive(active);
  },
  { flush: "sync" },
);
watch(
  movementInputOwned,
  (owned) => {
    if (!owned) releaseMovement();
  },
  { flush: "sync" },
);

/** Movement-key half of the global keydown arbitration (App.vue calls in). */
function movementKeyDown(ev: KeyboardEvent): boolean {
  if (!movementRunActive.value) {
    if (movementDirection(ev) !== undefined) {
      ev.preventDefault();
      return true;
    }
    return false;
  }
  if (!movementDriver.keyDown(ev)) {
    movementDriver.flushPending();
    return false;
  }
  ev.preventDefault();
  return true;
}

/** The global keyup half: release or restore the held movement direction. */
function movementKeyUp(ev: KeyboardEvent): void {
  if (!movementDriver.keyUp(ev)) return;
  if (movementRunActive.value) ev.preventDefault();
}

function releaseMovement(): void {
  movementDriver.loseOwnership();
}

function flushPendingMovement(): void {
  movementDriver.flushPending();
}

/**
 * A printable keystroke that arrived outside the input line mirrors into it
 * exactly like the focused path does: through the edit message only. The
 * engine also appends printable key events to its edit line, and a sendKey
 * here would be buffered until the next engine tick while the edit applies
 * at once — so the same character landed twice (the "llook" after Start over).
 * No waitKey can be pending here: a blocking key wait sets
 * state.waitingForKey, handled by the raw-key branch above.
 */
function mirrorPrintableChar(char: string): void {
  inputEl.value?.focus({ preventScroll: true });
  inputLine.value += char;
  sendEdit(inputLine.value);
}

function submit(): void {
  if (composing.value) return;
  if (state.prompt) {
    submitPrompt(promptLine.value);
    return;
  }
  const text = inputLine.value.trim();
  if (text.length === 0) {
    // Empty Enter sends raw Enter key (0x000d) to wake have.key() loops (e.g. title screens)
    sendKey(0x000d);
    return;
  }
  inputLine.value = "";
  if (inputEl.value) inputEl.value.value = "";
  submitBrowserLine(engine, text);
}

/** Split-mode wipe handle: a thin drag strip tracking the composited divider. */
let splitDragEl: HTMLElement | null = null;
const splitFrame = pointerFrame(() => {
  splitDragEl = null;
});
watch([debugViewMode, debugOpen], () => splitFrame.cancel(), { flush: "sync" });
onBeforeUnmount(splitFrame.cancel);

function onSplitDown(ev: PointerEvent): void {
  if (ev.button !== 0 || !splitFrame.begin(ev)) return;
  splitDragEl = ev.currentTarget as HTMLElement;
  ev.preventDefault();
}

function onSplitMove(ev: PointerEvent): void {
  if (!splitDragEl || !splitFrame.owns(ev)) return;
  const rect = splitDragEl.parentElement?.getBoundingClientRect();
  if (!rect || rect.width <= 0) return;
  const next = Math.min(0.98, Math.max(0.02, (ev.clientX - rect.left) / rect.width));
  splitFrame.schedule(ev, () => {
    splitAt.value = next;
  });
}

function onSplitUp(ev: PointerEvent): void {
  if (!splitFrame.owns(ev)) return;
  onSplitMove(ev);
  splitFrame.finish(ev);
  splitDragEl = null;
}

onMounted(() => {
  void presentation.initStage(props.crtAmount);
  if (!props.touchControls) nextTick(claimGameFocus);
  // Callers close whatever held the keyboard first (the agent, a sheet);
  // the input re-enables on the next render, so focus lands after it.
  bridge.focusGameInput = focusGameInputBridge;
  bridge.fillGameInput = fillGameInputBridge;
});

/** Scroll the game screen to the top of the visible viewport (keyboard up). */
function revealScreen(): void {
  screenEl.value?.scrollIntoView({ block: "start" });
}

defineExpose({
  rootEl,
  revealScreen,
  inputEl,
  focusInput,
  triggerKey,
  flushPendingMovement,
  onPromptKey,
  onModalKey,
  movementKeyDown,
  movementKeyUp,
  releaseMovement,
  mirrorPrintableChar,
  submit,
  handlePromptType,
});
</script>

<template>
  <div
    ref="rootEl"
    class="play-area"
    :class="{
      'with-touch': touchControls && state.phase === 'running',
      inspecting: debugOpen && state.phase === 'running' && !inspectorDocked,
    }"
    :style="stageStyle"
  >
    <div v-show="state.phase === 'running'" ref="stageEl" class="stage">
      <div
        ref="screenEl"
        class="screen"
        :class="{
          active: state.phase === 'running',
          'gpu-stage': !!gpuBackend,
          tube: !!gpuBackend && crtAmount > 0,
          'flat-keys': flatScreen && gameFocused,
          shaking: shakeSurfaceStyle !== undefined,
          remixing: state.powerUp.open && state.powerUp.mode !== 'ask',
        }"
        :style="screenCursor ? { cursor: screenCursor } : undefined"
        @click="onScreenClick"
        @contextmenu="onScreenContextMenu"
        @pointerdown="onScreenPointerDown"
        @pointermove="onScreenPointerMove"
        @pointerleave="cancelPcModalPress($event.pointerId)"
        @pointerup="onScreenPointerUp"
        @pointercancel="onScreenPointerCancel"
        @lostpointercapture="onScreenPointerLostCapture"
      >
        <canvas
          v-show="!!gpuBackend"
          :ref="bindGpuCanvas"
          class="game-surface"
          width="960"
          height="600"
          data-testid="gpu-canvas"
          :style="shakeSurfaceStyle"
        />
        <!-- The composed 320x200 frame: Playwright pixel probe and no-GPU fallback. -->
        <canvas
          v-show="!gpuBackend"
          :ref="bindCanvas"
          class="game-surface"
          width="320"
          height="200"
          data-testid="game-canvas"
          :style="shakeSurfaceStyle"
        />

        <!-- Native keyboard/IME capture; the engine renders the only visible command line. -->
        <form
          v-if="state.phase === 'running'"
          class="input-row"
          @click.stop
          @submit.prevent="onVirtualKey(AGI_KEY.ENTER)"
        >
          <input
            id="game-command"
            :disabled="inputDisabled"
            aria-label="Game command"
            aria-description="Shift+Tab leaves the game"
            ref="inputEl"
            v-model="nativeInput"
            :inputmode="state.prompt?.kind === 'getnum' ? 'numeric' : 'text'"
            data-testid="input-line"
            autocomplete="off"
            autocapitalize="off"
            enterkeyhint="send"
            spellcheck="false"
            @input="onInputEdit"
            @compositionstart="composing = true"
            @compositionend="onCompositionEnd"
          />
        </form>

        <!-- Notes about the game in play sit just above the engine's bottom
             text rows, where the command line is drawn, at every size. -->
        <slot name="room-generation" />
        <div
          v-if="state.phase === 'running' && $slots['screen-notes']"
          class="screen-notes"
          @click.stop
          @pointerdown.stop
        >
          <slot name="screen-notes" />
          <GameStoppedNote />
        </div>

        <!-- Draggable visual/priority wipe for the dock's Split mode. -->
        <div
          v-if="debugViewMode === 'split' && debugOpen"
          class="split-handle"
          :style="{ left: `${splitAt * 100}%` }"
          data-testid="split-handle"
          role="slider"
          aria-label="Split position"
          :aria-valuenow="Math.round(splitAt * 100)"
          aria-valuemin="0"
          aria-valuemax="100"
          title="Drag to move the split"
          @pointerdown.stop="onSplitDown"
          @pointermove="onSplitMove"
          @pointerup="onSplitUp"
          @pointercancel="splitFrame.cancel"
          @lostpointercapture="splitFrame.cancel"
          @click.stop
        >
          <span class="split-grip">◂▸</span>
        </div>

        <GuidedPlacement
          v-if="inspectorDocked && guidedPlacement"
          :pic-row="presentation.lastFrame.value?.picRow ?? 1"
        />
        <InspectorOverlay v-if="debugOpen && state.phase === 'running' && !guidedPlacement" />
        <DebugDock
          v-if="debugOpen && state.phase === 'running' && !inspectorDocked"
          @close="debugOpen = false"
        />
      </div>
      <!-- Notices over the stage's corner (toasts), with the transport's
           floating card beside them, never over them. -->
      <div class="stage-actions">
        <div id="transport-card-host" class="transport-card-host"></div>
        <slot name="stage-actions" />
      </div>
    </div>

    <TouchControls
      v-if="touchControls && state.phase === 'running'"
      :disabled="agentBlocksGame || state.paused"
      :keyboard-disabled="inputDisabled"
      :navigating="state.modal !== null"
      :typing="state.prompt !== null"
      :hold="state.holdToMove"
      :profile="state.profile"
      :menu="amigaMenuReady"
      :key-labels="touchKeyCaptions"
      @direction="onTouchDirection"
      @key="onVirtualKey"
      @menu="onTouchMenu"
      @keyboard="focusInput"
    />

    <!-- The slim strip under the stage: the one transport, then quiet key hints.
         Captions never overlay the game: all game text is on the CRT. -->
    <div v-if="state.phase === 'running'" class="play-strip">
      <TransportBar
        v-if="engine.transport"
        :model="engine.transport"
        card-host="#transport-card-host"
      />
      <div class="play-hints">
        <!-- Phone browsers start sound only from a tap or key press. -->
        <span
          class="sound-hint"
          data-testid="sound-hint"
          :aria-hidden="!state.soundLocked || state.soundMuted || state.paused"
        >
          {{ touchControls ? "Tap for sound" : "Click or press a key for sound" }}
        </span>
        <UiButton
          v-if="bridge.fullscreenSupported && !inspectorDocked"
          size="sm"
          variant="ghost"
          icon="expand"
          class="fullscreen-button"
          data-testid="fullscreen"
          :aria-label="fullscreenLabel"
          :title="fullscreenLabel"
          @mousedown.prevent
          @click="bridge.toggleFullscreen()"
        >
          {{ fullscreenLabel }}
        </UiButton>
        <div
          ref="keyHelpEl"
          class="key-help"
          @mouseenter="keyHelpOpen = true"
          @mouseleave="keyHelpOpen = keyHelpPinned"
        >
          <button
            type="button"
            class="keys-led"
            :class="{ on: gameFocused }"
            data-testid="game-keys"
            aria-controls="game-input-help"
            :aria-expanded="keyHelpOpen"
            @mousedown.prevent
            @click="toggleKeyHelp"
          >
            <span class="led" aria-hidden="true"></span>
            <span class="keys-led-label">
              <span>{{ gameFocused ? "Keys go to the game" : "Click the game to play" }}</span>
            </span>
          </button>
          <div
            v-if="keyHelpOpen"
            id="game-input-help"
            class="key-help-bubble"
            data-testid="game-key-help"
            data-shell-keys
            role="region"
            aria-label="Game keys"
          >
            <template v-if="!state.walkthrough.seeking && !state.historyView.active">
              <p v-if="state.prompt" class="caption" data-testid="prompt-hint">
                Type your answer on the screen · Enter to accept · Esc to cancel
              </p>
              <p v-else-if="state.modal === 'menu'" class="caption" data-testid="menu-hint">
                Game menu: arrows to move, Enter to choose, Esc to close
              </p>
              <p
                v-else-if="state.modal === 'inventory'"
                class="caption"
                data-testid="inventory-hint"
              >
                Arrows to select · Enter to choose · Esc to return
              </p>
              <p
                v-else-if="state.modal !== null && !modalWaitsOnClock(state.modal)"
                class="caption"
                data-testid="modal-hint"
              >
                A message is open: press Enter to continue
              </p>
              <p v-else-if="state.textMode" class="caption" data-testid="text-mode-hint">
                Use the keys requested by the game
              </p>
              <p v-else-if="hasKeyPrompt" class="caption" data-testid="title-prompt-hint">
                {{ touchControls ? `Tap screen or: ${keyPromptHint}` : keyPromptHint }}
              </p>
            </template>

            <p v-if="state.resumed" class="caption resume-caption" data-testid="resume-caption">
              Resumed where you left off
            </p>
            <strong>Game keys</strong>
            <UiIconButton
              class="key-help-close"
              icon="x"
              label="Close"
              size="sm"
              @click="closeKeyHelp"
            />
            <ul>
              <li>Type to talk</li>
              <li>Arrows or numpad to walk</li>
              <li>Enter answers a message</li>
              <li v-if="escOpensMenu">Esc for the game menu</li>
              <li v-if="amigaMenuReady && !touchControls">
                Hold the right mouse button for the game menu
              </li>
              <li>Shift+Tab leaves the game</li>
              <li v-if="touchControls">Type opens the keyboard · Keys opens F1–F10</li>
            </ul>
          </div>
        </div>
        <!-- Shell actions docked in the strip (Play's Agent), clear of the stage. -->
        <slot name="strip-actions" />
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Desktop: the stage takes every row the bar and strip leave and centres the
   screen on black; its size is the fit from the script (stageScreenWidth). */
.play-area:not(.with-touch) {
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.play-area:not(.with-touch) .stage {
  flex: 1 1 0;
  width: 100%;
  min-height: 0;
}
.stage {
  position: relative;
  display: grid;
  place-items: center;
  min-width: 0;
}
/* The inspector docks just outside the screen's right edge on wide windows. */
@media (min-width: 1180px) and (orientation: landscape) {
  .play-area.inspecting:not(.with-touch):has(.debug-dock:not(.floating)) .stage {
    box-sizing: border-box;
    padding-right: 344px;
  }
  .play-area.inspecting:not(.with-touch):has(.debug-dock:not(.floating)) .stage-actions {
    right: calc(344px + var(--space-2));
    max-width: calc(100% - 344px - 2 * var(--space-2));
  }
}
.stage-actions {
  position: absolute;
  right: var(--space-2);
  bottom: var(--space-3);
  z-index: 3;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  gap: var(--space-2);
  max-width: calc(100% - 2 * var(--space-2));
  pointer-events: none;
}
.stage-actions > :deep(*) {
  pointer-events: auto;
}
.with-touch .stage-actions {
  right: var(--space-1);
  bottom: var(--space-1);
}
.screen-notes {
  position: absolute;
  right: var(--space-2);
  /* The bottom three of the 25 text rows hold the command line (row 22 by default). */
  bottom: calc(100% * 3 / 25);
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  max-width: calc(100% - 2 * var(--space-2));
  pointer-events: none;
}
.screen-notes > :deep(*) {
  pointer-events: auto;
}
.transport-card-host {
  display: flex;
  min-width: 0;
}
.transport-card-host:empty {
  display: none;
}

.screen {
  position: relative;
  background: var(--agi-0);
  box-shadow: 0 0 0 1px var(--hairline);
  transition: box-shadow var(--duration) var(--ease-out);
}
.screen.tube {
  box-shadow: none;
}
.screen.remixing:not(.tube) {
  box-shadow: 0 0 0 2px var(--warn-line);
}

.game-surface {
  display: block;
  width: var(--game-width);
  aspect-ratio: var(--game-aspect);
  height: auto;
  image-rendering: pixelated;
  outline: none;
  background: var(--agi-0);
}

.screen.shaking {
  overflow: hidden;
}

/* Split-mode wipe: a wide invisible drag strip with a visible edge and grip. */
.split-handle {
  position: absolute;
  top: 0;
  bottom: 0;
  width: 24px;
  margin-left: -12px;
  cursor: ew-resize;
  touch-action: none;
  z-index: var(--z-sticky);
}
.split-handle::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  margin-left: -1px;
  background: var(--ink);
  box-shadow: 0 0 4px var(--scrim);
}
.split-grip {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  padding: 3px 5px;
  border: 1px solid var(--action);
  border-radius: var(--radius);
  color: var(--action);
  background: var(--surface-overlay);
  font-size: var(--text-2xs);
  line-height: 1;
  white-space: nowrap;
  pointer-events: none;
}
@media (any-pointer: coarse) {
  .split-handle {
    width: 44px;
    margin-left: -22px;
  }
}

/* The key status takes one row; its bubble floats above the strip. */
.play-strip {
  position: relative;
  container: play-strip / inline-size;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-5);
  width: 100%;
  min-height: var(--shell-strip-h);
  box-sizing: border-box;
  padding: var(--space-2) var(--space-6);
  border-top: 1px solid var(--hairline);
  background: var(--surface-0);
}
.play-hints {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-3);
  max-width: 100%;
  margin-left: auto;
  color: var(--ink-3);
  font: var(--text-xs) / var(--leading-tight) var(--font-sans);
}
.sound-hint {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Keep the seek target steady when sound unlocks or playback pauses. */
.sound-hint[aria-hidden="true"] {
  visibility: hidden;
}
/* Agent already resized the column when open, so collapse its away slot instead of holding space. */
.play-hints :deep(.agent-button--away) {
  display: none;
}
@container play-strip (max-width: 980px) {
  .play-hints {
    gap: var(--space-2);
  }
  :deep(.transport) {
    flex-basis: 260px;
  }
  .fullscreen-button {
    width: var(--control-h-sm);
    padding: 0;
  }
  .fullscreen-button :deep(.ui-btn__label) {
    display: none;
  }
}
@media (pointer: coarse) {
  @container play-strip (max-width: 980px) {
    .fullscreen-button {
      width: var(--control-h-touch);
    }
  }
}
.key-help {
  position: relative;
}
.key-help-bubble {
  position: absolute;
  z-index: 10;
  bottom: 100%;
  right: 0;
  width: min(300px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-pop);
  color: var(--ink-2);
  text-align: left;
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.key-help-bubble .caption {
  margin: 0 0 var(--space-3);
  padding-right: var(--control-h-sm);
  color: var(--ink);
}
.key-help-bubble ul {
  list-style: none;
  padding: 0;
  margin: var(--space-2) 0 0;
}
.key-help-close {
  position: absolute;
  top: var(--space-1);
  right: var(--space-1);
}
@media (max-width: 900px) {
  .play-strip {
    gap: var(--space-2) var(--space-4);
    padding: var(--space-2) var(--space-4);
  }
  /* Reserve the timeline row while TransportBar loads so the sound hint
     and buttons stay under the player's finger. */
  .play-strip:has(> .play-hints:only-child)::before {
    content: "";
    flex: 1 1 360px;
    height: var(--control-h-sm);
  }
  .play-hints {
    flex-basis: 100%;
    justify-content: flex-end;
  }
  .sound-hint {
    margin-right: auto;
  }
  .key-help {
    position: static;
  }
  .key-help-bubble {
    right: var(--space-4);
    left: var(--space-4);
    width: auto;
  }
}
@media (max-width: 900px) and (orientation: portrait) {
  .sound-hint[aria-hidden="true"] {
    display: none;
  }
}
@media (max-width: 600px) {
  .play-strip:has(> .play-hints:only-child)::before {
    height: var(--control-h-touch);
  }
}
@media (max-width: 520px) {
  .play-hints {
    gap: var(--space-2);
  }
}

.input-row {
  position: absolute;
  bottom: 0;
  left: 50%;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}
.input-row input {
  font-size: var(--text-lg);
}
/* The CRT lights its own glass while the game has the keyboard (AgiStage
   setAttention). Flat screens (CRT Off and the 2D fallback) outline the
   screen outside the picture instead. */
.screen.flat-keys {
  outline: 2px solid var(--action-line);
  outline-offset: 3px;
}
.keys-led {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  flex: none;
  height: var(--control-h-xs);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-pill);
  background: none;
  color: var(--ink-3);
  font: inherit;
  white-space: nowrap;
  cursor: pointer;
}
/* Reserve the widest label so focus cannot reflow the strip during a click. */
.keys-led-label {
  display: grid;
}
.keys-led-label > span,
.keys-led-label::after {
  grid-area: 1 / 1;
}
.keys-led-label::after {
  content: "Click the game to play";
  visibility: hidden;
}
.keys-led:hover {
  color: var(--ink);
}
.keys-led.on {
  color: var(--ink-2);
}
.led {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ink-disabled);
  transition:
    background var(--duration) var(--ease-out),
    box-shadow var(--duration) var(--ease-out);
}
.keys-led.on .led {
  background: var(--action);
  box-shadow: 0 0 6px var(--action);
}
</style>
