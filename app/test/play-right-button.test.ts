import assert from "node:assert/strict";
import { test } from "node:test";
import { nextTick, reactive, shallowRef, watch } from "vue";
import {
  createScreenPointerState,
  screenPointerContextMenu,
  screenPointerDown,
  screenPointerModeChange,
  screenPointerUp,
  type ScreenPointerContext,
  type ScreenPointerEffect,
} from "../src/play/screenPointerMachine.ts";

// Run the screen pointer state machine with Vue's reactive scheduling. No
// browser is needed to delay a Windows contextmenu.
function rightButtonHarness() {
  const props = reactive({ inspectorDocked: true });
  const gameRoomMenu = shallowRef<{ x: number; y: number; room: number }>();
  const calls: string[] = [];
  let state = createScreenPointerState();

  function ctx(): ScreenPointerContext {
    return {
      inspectorDocked: props.inspectorDocked,
      presentation: "amiga",
      amigaMenuReady: true,
      amigaMenuOpen: false,
    };
  }

  function apply(effects: readonly ScreenPointerEffect[], onPrevent?: () => void): void {
    for (const effect of effects) {
      if (effect.type === "preventDefault") onPrevent?.();
      else if (
        effect.type === "menuOpen" ||
        effect.type === "menuRelease" ||
        effect.type === "menuCancel"
      )
        calls.push("strip");
      else if (effect.type === "amigaRightButton") calls.push("game");
      else if (effect.type === "clearCreateRoomMenu") gameRoomMenu.value = undefined;
      else if (effect.type === "openCreateRoomMenu")
        gameRoomMenu.value = { x: effect.clientX, y: effect.clientY, room: 7 };
    }
  }

  watch(
    () => props.inspectorDocked,
    (docked) => {
      const next = screenPointerModeChange(state, docked);
      state = next.state;
      apply(next.effects);
    },
  );

  const pointer = {
    pointerId: 1,
    button: 2,
    pointerType: "mouse",
    isPrimary: true,
    clientX: 100,
    clientY: 150,
    titleBarPoint: null,
    menuPoint: { x: 100, y: 150 },
  };
  const handlers = {
    down(event: typeof pointer) {
      const next = screenPointerDown(state, event, ctx());
      state = next.state;
      apply(next.effects);
    },
    up(event: typeof pointer) {
      const next = screenPointerUp(state, event);
      state = next.state;
      apply(next.effects);
    },
  };
  const menu = () => {
    let prevented = false;
    const next = screenPointerContextMenu(state, { button: 2, clientX: 100, clientY: 150 }, ctx());
    state = next.state;
    apply(next.effects, () => {
      prevented = true;
    });
    return prevented;
  };
  return { props, gameRoomMenu, calls, handlers, pointer, menu };
}

for (const returnBeforeMenu of [false, true]) {
  test(`a Create press is consumed without room actions after leaving the mode (contextmenu in ${returnBeforeMenu ? "Create again" : "Play"})`, async () => {
    const rig = rightButtonHarness();
    rig.handlers.down(rig.pointer);
    rig.props.inspectorDocked = false;
    await nextTick();
    rig.handlers.up(rig.pointer);
    if (returnBeforeMenu) {
      rig.props.inspectorDocked = true;
      await nextTick();
    }
    assert.equal(rig.menu(), true, "the old gesture still consumes the browser contextmenu");
    assert.equal(rig.gameRoomMenu.value, undefined, "the retired Create gesture has no action");
    assert.deepEqual(rig.calls, [], "the gesture cannot fall through to a Play owner");
    rig.props.inspectorDocked = true;
    await nextTick();
    assert.equal(rig.gameRoomMenu.value, undefined, "returning to Create has no stale room menu");
    rig.handlers.down(rig.pointer);
    rig.handlers.up(rig.pointer);
    assert.equal(rig.menu(), true);
    assert.deepEqual(
      rig.gameRoomMenu.value,
      { x: 100, y: 150, room: 7 },
      "a fresh Create gesture works",
    );
  });
}
