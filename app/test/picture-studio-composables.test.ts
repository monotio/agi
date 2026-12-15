import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { effectScope, ref, shallowRef } from "vue";
import type { TraceTransform } from "../../src/creative/imageAttachments.ts";
import type { Point } from "../../src/studio/shapes.ts";
import { usePictureCanvasMenu } from "../src/studio/usePictureCanvasMenu.ts";
import { usePictureMarginPointer } from "../src/studio/usePictureMarginPointer.ts";
import { usePictureTraceUnderlay } from "../src/studio/usePictureTraceUnderlay.ts";

function frameQueue() {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 1;
  return {
    frame: (callback: FrameRequestCallback) => {
      const id = next++;
      frames.set(id, callback);
      return id;
    },
    cancelFrame: (id: number) => {
      frames.delete(id);
    },
    paint() {
      const pending = [...frames.values()];
      frames.clear();
      for (const callback of pending) callback(0);
    },
    get size() {
      return frames.size;
    },
  };
}

describe("usePictureTraceUnderlay", () => {
  function pointerTarget(width = 100, height = 100) {
    return {
      captured: undefined as number | undefined,
      parentElement: {
        getBoundingClientRect: () => ({ width, height }),
      },
      setPointerCapture(this: { captured: number | undefined }, pointer: number) {
        this.captured = pointer;
      },
    } as unknown as HTMLButtonElement & { captured: number | undefined };
  }

  function pointerEvent(
    target: HTMLButtonElement,
    overrides: Partial<PointerEvent> = {},
  ): PointerEvent {
    return {
      button: 0,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      currentTarget: target,
      ...overrides,
    } as PointerEvent;
  }

  it("commits the transform computed at pointer release, not a stale stored transform", () => {
    const scope = effectScope();
    const run = scope.run(() => {
      const calls: (TraceTransform & { release: boolean })[] = [];
      const underlay = {
        transform: { x: 0, y: 0, scale: 1 },
        adjust(next: TraceTransform, release: boolean) {
          calls.push({ ...next, release });
        },
      };
      const queue = frameQueue();
      const trace = usePictureTraceUnderlay({ underlay: () => underlay, ...queue });
      return { calls, trace };
    })!;
    const target = pointerTarget();
    run.trace.grab(pointerEvent(target), "move");
    run.trace.release(pointerEvent(target, { clientX: 116, clientY: 100 }));
    assert.equal(run.calls.length, 2);
    assert.equal(run.calls[0]!.release, false);
    assert.equal(run.calls[1]!.release, true);
    assert.ok(Math.abs(run.calls[1]!.x - 25.6) < 0.000001);
    assert.equal(run.calls[1]!.x, run.calls[0]!.x);
    assert.equal(run.calls[1]!.y, 0);
    scope.stop();
  });

  it("previews an arrow-key nudge at once and commits that same transform once", () => {
    const scope = effectScope();
    const run = scope.run(() => {
      const calls: (TraceTransform & { release: boolean })[] = [];
      const underlay = {
        transform: { x: 10, y: 20, scale: 2 },
        adjust(next: TraceTransform, release: boolean) {
          calls.push({ ...next, release });
        },
      };
      const queue = frameQueue();
      const trace = usePictureTraceUnderlay({ underlay: () => underlay, ...queue });
      return { calls, trace };
    })!;
    const event = {
      key: "ArrowRight",
      preventDefault: () => {},
      stopPropagation: () => {},
    } as KeyboardEvent;
    run.trace.key(event, "move");
    assert.deepEqual(run.calls, [{ x: 11, y: 20, scale: 2, release: false }]);
    run.trace.flushKeys();
    assert.deepEqual(run.calls, [
      { x: 11, y: 20, scale: 2, release: false },
      { x: 11, y: 20, scale: 2, release: true },
    ]);
    scope.stop();
  });
});

describe("usePictureCanvasMenu", () => {
  it("builds Delete line for a line selection and dispatches it to remove", () => {
    const scope = effectScope();
    const calls: string[] = [];
    const selectedId = ref<string | undefined>("line-1");
    const menu = scope.run(() =>
      usePictureCanvasMenu({
        stage: () => null,
        viewport: () => ({ zoom: 2, pixelAspect: 2, offsetX: 0, offsetY: 0 }),
        cursor: () => ({ x: 0, y: 0 }),
        lens: () => "visual",
        tool: () => "point",
        unlocks: () => ({ visual: false, priority: false }),
        room: () => 1,
        documentLines: () => ["vis 1", "line 10,10 20,20"],
        selectionMask: () => null,
        handles: () => null,
        handleList: () => [],
        selectedId,
        pressInput: () => calls.push("press input"),
        editing: {
          editableItems: { value: [{}] },
          several: { value: false },
          editable: { value: { commandLines: [2] } },
          item: { value: { openLine: 1, closeLine: 3 } },
          grouped: { value: false },
          setMeta: () => true,
          duplicate: () => calls.push("duplicate"),
          ungroup: () => calls.push("ungroup"),
          remove: () => calls.push("remove"),
          removePoint: () => true,
          combine: () => true,
          between: { value: { members: [], between: [], looseCommands: [] } },
        },
        selection: {
          selectedRow: { value: {} },
          selectedIds: { value: ["line-1"] },
          itemIds: { value: ["line-1"] },
          pick: () => calls.push("pick"),
          selectItems: () => calls.push("select items"),
        },
        walker: {
          start: shallowRef<Point | null>(null),
          goal: shallowRef<Point | null>(null),
          aim: shallowRef<Point | null>(null),
          selectedDoorId: shallowRef<string | null>(null),
          setStart: () => calls.push("walk from"),
          walkTo: () => calls.push("walk to"),
        },
        drawingCursor: () => null,
        setTool: () => calls.push("tool"),
        inputShortcut: () => false,
        actions: {
          keepFocus: () => calls.push("focus"),
          showWalkTools: () => calls.push("walk tools"),
          playHere: () => calls.push("play"),
          say: () => calls.push("say"),
        },
      }),
    )!;
    menu.open({ x: 10, y: 20 }, { x: 50, y: 60 });
    assert.deepEqual(
      menu.items.value.map((item) => [item.id, item.label]),
      [
        ["duplicate", "Duplicate"],
        ["priority", "Priority…"],
        ["delete", "Delete line"],
        ["play", "Play here"],
      ],
    );
    menu.pick("delete");
    assert.deepEqual(calls, ["focus", "remove"]);
    assert.equal(menu.menu.value, null);
    scope.stop();
  });
});

describe("usePictureMarginPointer", () => {
  function fixture(readOnly = ref(false)) {
    const calls: string[] = [];
    const drags: number[] = [];
    const pane = {
      getBoundingClientRect: () => ({ left: 32, top: 20 }),
    };
    const stage = {
      captured: undefined as number | undefined,
      clientLeft: 0,
      clientTop: 0,
      clientWidth: 500,
      clientHeight: 400,
      querySelector: () => pane,
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
      setPointerCapture(this: { captured: number | undefined }, pointer: number) {
        this.captured = pointer;
      },
      hasPointerCapture(this: { captured: number | undefined }, pointer: number) {
        return this.captured === pointer;
      },
      releasePointerCapture(this: { captured: number | undefined }, pointer: number) {
        if (this.captured === pointer) this.captured = undefined;
      },
    } as unknown as HTMLElement & { captured: number | undefined };
    const input = {
      altHeld: { value: false },
      pointer: {
        press: () => calls.push("press"),
        drag: ({ event }: { event: PointerEvent }) => {
          calls.push("drag");
          drags.push(event.clientX);
        },
        release: () => calls.push("release"),
        abort: () => calls.push("abort"),
      },
    };
    const queue = frameQueue();
    return {
      calls,
      drags,
      stage,
      input,
      queue,
      readOnly,
      event(overrides: Partial<PointerEvent> = {}): PointerEvent {
        return {
          button: 0,
          pointerId: 7,
          clientX: 10,
          clientY: 10,
          altKey: false,
          target: { closest: () => null },
          currentTarget: stage,
          ...overrides,
        } as PointerEvent;
      },
      options() {
        return {
          stage: () => stage,
          viewport: () => ({ zoom: 2, pixelAspect: 2 as const, offsetX: 0, offsetY: 0 }),
          tool: () => "select" as const,
          panning: () => false,
          input: () => input,
          readOnly: () => readOnly.value,
          frame: queue.frame,
          cancelFrame: queue.cancelFrame,
        };
      },
    };
  }

  it("throttles a captured drag to the latest cell each frame and readOnly aborts it", () => {
    const fixture = fixtureSetup();
    const scope = effectScope();
    const margin = scope.run(() => usePictureMarginPointer(fixture.options()))!;
    margin.down(fixture.event());
    assert.equal(fixture.stage.captured, 7);
    margin.move(fixture.event({ clientX: 14 }));
    margin.move(fixture.event({ clientX: 18 }));
    assert.deepEqual(fixture.drags, []);
    fixture.queue.paint();
    assert.deepEqual(fixture.drags, [18]);
    fixture.readOnly.value = true;
    assert.equal(fixture.stage.captured, undefined);
    assert.deepEqual(fixture.calls, ["press", "drag", "abort"]);
    margin.move(fixture.event({ clientX: 24 }));
    fixture.queue.paint();
    assert.deepEqual(fixture.drags, [18]);
    scope.stop();
  });

  it("unmounting aborts the captured margin pointer", () => {
    const fixture = fixtureSetup();
    const scope = effectScope();
    const margin = scope.run(() => usePictureMarginPointer(fixture.options()))!;
    margin.down(fixture.event());
    assert.equal(fixture.stage.captured, 7);
    scope.stop();
    assert.equal(fixture.stage.captured, undefined);
    assert.deepEqual(fixture.calls, ["press", "abort"]);
  });

  function fixtureSetup() {
    return fixture();
  }
});
