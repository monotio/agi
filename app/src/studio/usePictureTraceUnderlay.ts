import { onScopeDispose } from "vue";
import type { TraceTransform } from "../../../src/creative/imageAttachments.ts";
import { frameTask } from "../ui/frameTask.ts";

/** The trace's live transform and the attachment panel's adjustment callback. */
export interface PictureTraceTarget {
  readonly transform?: TraceTransform | undefined;
  readonly adjust?: ((transform: TraceTransform, release: boolean) => void) | undefined;
}

/** A prepared reference image shown on the art pane as a tracing guide. */
export interface PictureTraceUnderlay extends PictureTraceTarget {
  readonly pixels: Uint8Array;
  readonly opacity: number;
  readonly behindArt?: boolean;
}

export interface PictureTraceUnderlayOptions {
  readonly underlay: () => PictureTraceTarget | null | undefined;
  readonly frame?: ((callback: FrameRequestCallback) => number) | undefined;
  readonly cancelFrame?: ((handle: number) => void) | undefined;
}

/**
 * The trace underlay's move and scale handles. Pointer movement previews at
 * most once per animation frame; release commits the transform computed from
 * the release event itself. Arrow keys preview each step and coalesce into
 * one committed adjustment after the keys settle.
 */
export function usePictureTraceUnderlay(options: PictureTraceUnderlayOptions) {
  let traceDrag: {
    pointer: number;
    x: number;
    y: number;
    width: number;
    height: number;
    from: TraceTransform;
    kind: "move" | "scale";
  } | null = null;
  let traceKeyTimer: ReturnType<typeof setTimeout> | undefined;
  let traceKeyCommit: (() => void) | undefined;

  function underlay(): PictureTraceTarget | null | undefined {
    return options.underlay();
  }

  function flushKeys(): void {
    clearTimeout(traceKeyTimer);
    const commit = traceKeyCommit;
    traceKeyCommit = undefined;
    commit?.();
  }

  function grab(event: PointerEvent, kind: "move" | "scale"): void {
    if (traceDrag || event.button !== 0) return;
    flushKeys();
    const button = event.currentTarget as HTMLButtonElement;
    const bounds = button.parentElement!.getBoundingClientRect();
    traceDrag = {
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      width: bounds.width,
      height: bounds.height,
      from: { ...(underlay()?.transform ?? { x: 0, y: 0, scale: 1 }) },
      kind,
    };
    button.setPointerCapture(event.pointerId);
  }

  const traceFrame = frameTask(options.frame, options.cancelFrame);

  function move(event: PointerEvent): void {
    if (traceDrag?.pointer === event.pointerId) traceFrame.schedule(() => apply(event));
  }

  function apply(event: PointerEvent): TraceTransform | undefined {
    if (!traceDrag || traceDrag.pointer !== event.pointerId) return undefined;
    const { x, y, width, height, from, kind } = traceDrag;
    const dx = (event.clientX - x) / width;
    const dy = (event.clientY - y) / height;
    const next =
      kind === "move"
        ? {
            ...from,
            x: Math.max(-160, Math.min(160, from.x + dx * 160)),
            y: Math.max(-168, Math.min(168, from.y + dy * 168)),
          }
        : { ...from, scale: Math.max(0.25, Math.min(4, from.scale + (dx + dy) * 2)) };
    underlay()?.adjust?.(next, false);
    return next;
  }

  function release(event: PointerEvent, cancel = false): void {
    if (!traceDrag || traceDrag.pointer !== event.pointerId) return;
    traceFrame.cancel();
    if (cancel) underlay()?.adjust?.(traceDrag.from, false);
    else {
      const next = apply(event);
      underlay()?.adjust?.(next ?? underlay()?.transform ?? traceDrag.from, true);
    }
    traceDrag = null;
  }

  function key(event: KeyboardEvent, kind: "move" | "scale"): void {
    const direction: Record<string, readonly [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const step = direction[event.key];
    if (!step) return;
    event.preventDefault();
    event.stopPropagation();
    const from = underlay()?.transform ?? { x: 0, y: 0, scale: 1 };
    const next =
      kind === "move"
        ? {
            ...from,
            x: Math.max(-160, Math.min(160, from.x + step[0])),
            y: Math.max(-168, Math.min(168, from.y + step[1])),
          }
        : { ...from, scale: Math.max(0.25, Math.min(4, from.scale + (step[0] - step[1]) * 0.05)) };
    const adjust = underlay()?.adjust;
    adjust?.(next, false);
    clearTimeout(traceKeyTimer);
    traceKeyCommit = () => adjust?.(next, true);
    traceKeyTimer = setTimeout(flushKeys, 250);
  }

  onScopeDispose(() => {
    flushKeys();
    traceFrame.cancel();
  });

  return { grab, move, release, key, flushKeys };
}
