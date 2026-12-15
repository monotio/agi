import type { SoundEvent, SoundEventDataInput } from "../../../../src/sound/document.ts";

const SOUND_GRID_DRAG_THRESHOLD_PX = 3;
const SOUND_GRID_RESIZE_GRIP_PX = 8;

export function dragExceedsThreshold(point: {
  readonly originX: number;
  readonly originY: number;
  readonly x: number;
  readonly y: number;
}): boolean {
  return (
    Math.abs(point.x - point.originX) > SOUND_GRID_DRAG_THRESHOLD_PX ||
    Math.abs(point.y - point.originY) > SOUND_GRID_DRAG_THRESHOLD_PX
  );
}

const SOUND_GRID_MIN_RESIZE_NOTE_PX = 4;

function soundGridResizeGripWidth(width: number): number {
  // Keep narrow notes draggable and click-removable instead of letting a 1 px
  // resize grip swallow the entire note body.
  if (!Number.isFinite(width) || width < SOUND_GRID_MIN_RESIZE_NOTE_PX) return 0;
  return Math.min(SOUND_GRID_RESIZE_GRIP_PX, Math.floor(width / 2));
}

export function soundGridHitZone(point: {
  readonly x: number;
  readonly left: number;
  readonly right: number;
}): "body" | "resize" | undefined {
  const width = point.right - point.left;
  if (width <= 0 || point.x < point.left || point.x >= point.right) return undefined;
  return point.x >= point.right - soundGridResizeGripWidth(width) ? "resize" : "body";
}

function snapTick(tick: number, stepTicks: number): number {
  return Math.round(Math.round(tick / stepTicks) * stepTicks);
}

function pointedTick(tick: number, stepTicks: number, bypassSnap: boolean): number {
  return bypassSnap ? Math.round(tick) : snapTick(tick, stepTicks);
}

export function moveSoundGridNote(input: {
  readonly note: { readonly start: number; readonly end: number; readonly row: number };
  readonly grabOffsetTicks: number;
  readonly pointerTick: number;
  readonly pointerRow: number;
  readonly stepTicks: number;
  readonly bypassSnap: boolean;
  readonly minRow: number;
  readonly maxRow: number;
}): { readonly start: number; readonly end: number; readonly row: number } {
  const duration = input.note.end - input.note.start;
  const rawStart = input.pointerTick - input.grabOffsetTicks;
  const start = Math.max(0, pointedTick(rawStart, input.stepTicks, input.bypassSnap));
  const row = Math.max(input.minRow, Math.min(input.maxRow, input.pointerRow));
  return { start, end: start + duration, row };
}

export function resizeSoundGridNote(input: {
  readonly start: number;
  readonly pointerTick: number;
  readonly stepTicks: number;
  readonly bypassSnap: boolean;
}): { readonly start: number; readonly end: number; readonly durationTicks: number } {
  const end = pointedTick(input.pointerTick, input.stepTicks, input.bypassSnap);
  const durationTicks = Math.max(1, end - input.start);
  return { start: input.start, end: input.start + durationTicks, durationTicks };
}

export function soundGridCommittedData(input: {
  readonly original: SoundEvent["data"] | undefined;
  readonly replacement: SoundEventDataInput;
  readonly rowChanged: boolean;
}): SoundEventDataInput {
  return input.original !== undefined && !input.rowChanged ? input.original : input.replacement;
}

export function soundGridDrawAnchor(input: {
  readonly pointerTick: number;
  readonly stepStart: number;
  readonly bypassSnap: boolean;
}): number {
  return input.bypassSnap ? Math.max(0, Math.round(input.pointerTick)) : input.stepStart;
}

export function drawnSoundGridInterval(input: {
  readonly anchorStart: number;
  readonly pointerTick: number;
  readonly stepTicks: number;
  readonly bypassSnap: boolean;
}): { readonly start: number; readonly end: number } {
  const end = input.bypassSnap
    ? Math.round(input.pointerTick)
    : Math.round((Math.floor(input.pointerTick / input.stepTicks) + 1) * input.stepTicks);
  return { start: input.anchorStart, end: Math.max(input.anchorStart + 1, end) };
}
