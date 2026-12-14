<script setup lang="ts">
import { frameTask } from "../../ui/frameTask.ts";
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import type { SoundDocument, SoundEventDataInput } from "../../../../src/sound/document.ts";
import {
  DRUM_SOUNDS,
  gridTick,
  beatLengthLabel,
  setSoundInterval,
  silenceSoundEvent,
  timedSoundEvents,
  type TimedSoundEvent,
} from "../../../../src/sound/sequencer.ts";
import { PSG_BASE_FREQ } from "../../../../src/sound/sound.ts";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import {
  dragExceedsThreshold,
  drawnSoundGridInterval,
  moveSoundGridNote,
  resizeSoundGridNote,
  soundGridCommittedData,
  soundGridDrawAnchor,
  soundGridHitZone,
} from "./soundGridGesture.ts";
const props = defineProps<{
  readOnly?: boolean;
  document: SoundDocument;
  tempo: number;
  division: number;
  voice: number;
  volume: number;
  position: number;
  selected: string | undefined;
  pageStart: number;
}>();
const emit = defineEmits<{
  edit: [document: SoundDocument];
  select: [id: string | undefined];
  cursor: [label: string];
  voice: [lane: number];
  error: [message: string];
  audition: [lane: number, data: SoundEventDataInput];
  "update:pageStart": [start: number];
}>();
const canvas = useTemplateRef("canvas");
const drumCanvas = useTemplateRef("drumCanvas");
const notes = computed(() => timedSoundEvents(props.document));
const low = computed(() =>
  Math.min(48, ...notes.value.filter((n) => n.event.data.kind === "tone").map((n) => midi(n))),
);
const high = computed(() =>
  Math.max(84, ...notes.value.filter((n) => n.event.data.kind === "tone").map((n) => midi(n))),
);
const drums = computed(() =>
  DRUM_SOUNDS.filter(
    (d, i) =>
      i < 3 ||
      notes.value.some((n) => n.event.data.kind === "noise" && n.event.data.control === d.control),
  ),
);
const raw = computed(() => notes.value.some((n) => n.event.data.kind === "raw"));
const pitchRows = computed(() => high.value - low.value + 1);
const rows = computed(() => pitchRows.value + drums.value.length + (raw.value ? 1 : 0));
const steps = computed(() =>
  Math.max(
    32,
    Math.ceil(
      (Math.max(0, ...notes.value.map((n) => n.end)) * props.tempo * props.division) / 14400,
    ) + 4,
  ),
);
const ROW_HEIGHT = 20;
const width = computed(() => 64 + 32 * 26),
  height = computed(() => 24 + rows.value * ROW_HEIGHT);
const toneHeight = computed(() => 24 + pitchRows.value * ROW_HEIGHT);
const drumHeight = computed(() => height.value - toneHeight.value);
const lastPageStart = computed(() => Math.max(0, Math.floor((steps.value - 1) / 32) * 32));
const cursor = ref({ step: 0, row: 8 });
const cursorTick = ref<number>();
const live = ref("");
type DragMode = "draw" | "move" | "resize";
interface DragState {
  pointer: number;
  target: HTMLCanvasElement;
  mode: DragMode;
  start: number;
  row: number;
  lane: number;
  end: number;
  hit: TimedSoundEvent | undefined;
  originStart: number;
  originEnd: number;
  originRow: number;
  originX: number;
  originY: number;
  grabOffsetTicks: number;
  moving: boolean;
}
let drag: DragState | undefined;
let hover: { id: string; zone: "body" | "resize" } | undefined;
const gestureFrame = frameTask();
onBeforeUnmount(gestureFrame.cancel);

function midi(note: TimedSoundEvent): number {
  return note.event.data.kind === "tone"
    ? Math.round(69 + 12 * Math.log2(PSG_BASE_FREQ / note.event.data.divisor / 440))
    : 0;
}
function noteRow(note: TimedSoundEvent): number {
  const data = note.event.data;
  return data.kind === "tone"
    ? high.value - midi(note)
    : data.kind === "noise"
      ? pitchRows.value + drums.value.findIndex((d) => d.control === data.control)
      : rows.value - 1;
}
function tickX(tick: number): number {
  return 64 + ((tick * props.tempo * props.division) / 14400 - props.pageStart) * 26;
}
function stepTicks(): number {
  return 14400 / props.tempo / props.division;
}
function rowLabel(row: number): string {
  if (row >= pitchRows.value) return drums.value[row - pitchRows.value]?.name ?? "Raw";
  const note = high.value - row;
  return `${["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"][note % 12]}${Math.floor(note / 12) - 1}`;
}
function cellLane(row: number): number {
  return row >= pitchRows.value && row < pitchRows.value + drums.value.length ? 3 : props.voice;
}
function rowLanes(row: number): readonly number[] {
  if (row < pitchRows.value) return [0, 1, 2];
  if (row < pitchRows.value + drums.value.length) return [3];
  return [0, 1, 2, 3];
}
function hitAt(step: number, row: number, exactTick?: number): TimedSoundEvent | undefined {
  const tick = exactTick ?? gridTick(step, props.tempo, props.division);
  return notes.value
    .filter(
      (n) =>
        n.event.lane === cellLane(row) &&
        n.event.data.kind !== "rest" &&
        noteRow(n) === row &&
        n.start <= tick &&
        n.end > tick,
    )
    .sort((a, b) => Number(b.event.lane === props.voice) - Number(a.event.lane === props.voice))[0];
}
function noteBounds(note: TimedSoundEvent): { left: number; right: number } {
  const x = tickX(note.start),
    length = Math.max(2, tickX(note.end) - x),
    left = x + 1;
  return { left, right: left + Math.max(1, length - 2) };
}
function hitPoint(cell: {
  x: number;
  row: number;
}): { note: TimedSoundEvent; zone: "body" | "resize" } | undefined {
  const candidates = notes.value
    .filter(
      (n) =>
        rowLanes(cell.row).includes(n.event.lane) &&
        n.event.data.kind !== "rest" &&
        noteRow(n) === cell.row,
    )
    .sort((a, b) => Number(b.event.lane === props.voice) - Number(a.event.lane === props.voice));
  for (const note of candidates) {
    const zone = soundGridHitZone({ x: cell.x, ...noteBounds(note) });
    if (zone) return { note, zone };
  }
  return undefined;
}
function noteRowRange(note: TimedSoundEvent): { minRow: number; maxRow: number } {
  if (note.event.data.kind === "tone") return { minRow: 0, maxRow: pitchRows.value - 1 };
  if (note.event.data.kind === "noise")
    return { minRow: pitchRows.value, maxRow: pitchRows.value + drums.value.length - 1 };
  const row = noteRow(note);
  return { minRow: row, maxRow: row };
}
function describe(hit?: TimedSoundEvent): void {
  const { step, row } = cursor.value,
    note = hit ?? hitAt(step, row, cursorTick.value),
    lane = note?.event.lane ?? cellLane(row);
  const ticks =
    note?.event.durationTicks ??
    gridTick(step + 1, props.tempo, props.division) - gridTick(step, props.tempo, props.division);
  const name = lane === 3 ? VOCABULARY.drums.label : `${VOCABULARY.voice.label} ${lane + 1}`;
  const label = `${name}, ${rowLabel(row)}, ${beatLengthLabel(ticks, props.tempo)}, ${ticks} ticks`;
  live.value = label.replace("½ beat", "half beat");
  emit("cursor", label);
  emit("select", note?.event.id);
}
function applyCursor(): void {
  const value = drag
    ? drag.mode === "resize"
      ? "ew-resize"
      : drag.moving
        ? "grabbing"
        : "grab"
    : hover?.zone === "resize"
      ? "ew-resize"
      : hover?.zone === "body"
        ? "grab"
        : "crosshair";
  for (const element of [canvas.value, drumCanvas.value]) if (element) element.style.cursor = value;
}
function draw(): void {
  if (canvas.value) drawSurface(canvas.value, 0, toneHeight.value);
  if (drumCanvas.value) drawSurface(drumCanvas.value, toneHeight.value, drumHeight.value);
}
function drawSurface(element: HTMLCanvasElement, offset: number, surfaceHeight: number): void {
  const c = element.getContext("2d");
  if (!c) return;
  const style = getComputedStyle(element),
    token = (name: string) => style.getPropertyValue(name).trim();
  const colours = [token("--action"), token("--warn"), token("--danger"), token("--ink-2")];
  const ratio = window.devicePixelRatio || 1;
  element.width = width.value * ratio;
  element.height = surfaceHeight * ratio;
  c.scale(ratio, ratio);
  c.translate(0, -offset);
  c.fillStyle = token("--surface-sunken");
  c.fillRect(0, 0, width.value, height.value);
  c.font = `${token("--text-2xs")} ${token("--font-mono")}`;
  for (let row = 0; row < rows.value; row++) {
    const y = 24 + row * ROW_HEIGHT,
      pitch = high.value - row,
      black = row < pitchRows.value && [1, 3, 6, 8, 10].includes(pitch % 12);
    c.fillStyle = token(black ? "--surface-0" : "--surface-1");
    c.fillRect(64, y, width.value - 64, ROW_HEIGHT - 1);
    c.fillStyle = token(black ? "--surface-3" : "--hairline-strong");
    c.fillRect(0, y, 60, ROW_HEIGHT - 1);
    c.fillStyle = token("--ink-2");
    if (row >= pitchRows.value || pitch % 12 === 0)
      c.fillText(rowLabel(row), 4, y + ROW_HEIGHT / 2 + 4, 56);
  }
  for (let localStep = 0; localStep <= 32; localStep++) {
    const step = props.pageStart + localStep;
    c.fillStyle = token(step % (props.division / 4) === 0 ? "--hairline-strong" : "--hairline");
    c.fillRect(64 + localStep * 26, 24, 1, height.value - 24);
    if (step % Math.max(1, props.division) === 0) {
      c.fillStyle = token("--ink-2");
      c.fillText(String(Math.floor(step / props.division) + 1), 66 + localStep * 26, 16);
    }
  }
  c.save();
  c.beginPath();
  c.rect(64, 24, width.value - 64, height.value - 24);
  c.clip();
  for (const note of notes.value) {
    if (note.event.data.kind === "rest") continue;
    const y = 24 + noteRow(note) * ROW_HEIGHT,
      bounds = noteBounds(note),
      noteWidth = bounds.right - bounds.left,
      dragged = drag?.hit?.event.id === note.event.id && drag.moving;
    c.globalAlpha =
      ("attenuation" in note.event.data
        ? 0.3 + (0.7 * (15 - note.event.data.attenuation)) / 15
        : 1) * (dragged ? 0.35 : 1);
    c.fillStyle = colours[note.event.lane]!;
    c.beginPath();
    c.roundRect(bounds.left, y + 2, noteWidth, ROW_HEIGHT - 4, 3);
    c.fill();
    c.globalAlpha = 1;
    if (note.event.id === props.selected) {
      c.strokeStyle = token("--ink");
      c.stroke();
    }
    if (hover?.id === note.event.id) {
      c.globalAlpha = 0.85;
      c.strokeStyle = token("--focus");
      c.stroke();
      c.globalAlpha = 1;
      c.fillStyle = token("--ink");
      c.fillRect(bounds.right - 3, y + 4, 2, ROW_HEIGHT - 8);
    }
  }
  c.strokeStyle = token("--focus");
  c.strokeRect(
    65 + (cursor.value.step - props.pageStart) * 26,
    25 + cursor.value.row * ROW_HEIGHT,
    24,
    ROW_HEIGHT - 2,
  );
  if (drag?.moving) {
    const x = tickX(drag.start),
      length = Math.max(2, tickX(drag.end) - x),
      y = 24 + drag.row * ROW_HEIGHT;
    c.fillStyle = colours[drag.lane]!;
    c.strokeStyle = colours[drag.lane]!;
    c.beginPath();
    c.roundRect(x + 1, y + 2, Math.max(1, length - 2), ROW_HEIGHT - 4, 3);
    c.globalAlpha = 0.35;
    c.fill();
    c.globalAlpha = 1;
    c.stroke();
  }
  if (props.position > 0) {
    c.fillStyle = token("--action");
    c.fillRect(tickX(Math.max(0, props.position - 1)), 24, 2, height.value - 24);
  }
  c.restore();
}
function pointerCell(
  event: PointerEvent,
): { step: number; row: number; x: number; y: number; tick: number } | undefined {
  const element = event.currentTarget as HTMLCanvasElement;
  const drum = element === drumCanvas.value;
  const bounds = element.getBoundingClientRect(),
    x = ((event.clientX - bounds.left) * width.value) / bounds.width,
    y =
      ((event.clientY - bounds.top) * (drum ? drumHeight.value : toneHeight.value)) /
        bounds.height +
      (drum ? toneHeight.value : 0);
  if (x < 64 || y < 24 || y >= height.value) return;
  return {
    step: props.pageStart + Math.max(0, Math.min(31, Math.floor((x - 64) / 26))),
    row: Math.floor((y - 24) / ROW_HEIGHT),
    x,
    y,
    tick: (((x - 64) / 26 + props.pageStart) * 14400) / props.tempo / props.division,
  };
}
function updatePageStart(start: number): void {
  const next = Math.max(0, Math.min(start, lastPageStart.value));
  if (next !== props.pageStart) emit("update:pageStart", next);
}
function down(event: PointerEvent): void {
  if (drag || (event.button !== 0 && event.button !== 2)) return;
  const cell = pointerCell(event);
  if (!cell) return;
  const target = event.currentTarget as HTMLCanvasElement;
  target.focus({ preventScroll: true });
  cursor.value = { step: cell.step, row: cell.row };
  cursorTick.value = cell.tick;
  const hit = hitPoint(cell);
  hover = hit ? { id: hit.note.event.id, zone: hit.zone } : undefined;
  if (props.readOnly) {
    describe(hit?.note);
    applyCursor();
    draw();
    return;
  }
  if (event.button === 2) {
    if (hit) emit("edit", silenceSoundEvent(props.document, hit.note.event.id));
    return;
  }
  if (!hit && cell.row < pitchRows.value && props.voice === 3) return;
  const lane = hit?.note.event.lane ?? cellLane(cell.row);
  emit("voice", lane);
  emit("select", hit?.note.event.id);
  const stepStart = gridTick(cell.step, props.tempo, props.division),
    stepEnd = gridTick(cell.step + 1, props.tempo, props.division),
    start =
      hit?.note.start ??
      soundGridDrawAnchor({ pointerTick: cell.tick, stepStart, bypassSnap: event.altKey }),
    end = hit?.note.end ?? start + (stepEnd - stepStart),
    row = hit ? noteRow(hit.note) : cell.row,
    mode: DragMode = hit ? (hit.zone === "resize" ? "resize" : "move") : "draw";
  drag = {
    pointer: event.pointerId,
    target,
    mode,
    start,
    end,
    row,
    lane,
    hit: hit?.note,
    originStart: start,
    originEnd: end,
    originRow: row,
    originX: cell.x,
    originY: cell.y,
    grabOffsetTicks: hit ? cell.tick - hit.note.start : 0,
    moving: mode === "resize",
  };
  target.setPointerCapture(event.pointerId);
  applyCursor();
  describe(hit?.note);
  draw();
}
function updateDrag(cell: { x: number; y: number; row: number; tick: number }, alt: boolean): void {
  if (!drag) return;
  if (drag.mode === "move") {
    if (
      !drag.moving &&
      dragExceedsThreshold({ originX: drag.originX, originY: drag.originY, x: cell.x, y: cell.y })
    )
      drag.moving = true;
    if (drag.moving && drag.hit) {
      const range = noteRowRange(drag.hit),
        moved = moveSoundGridNote({
          note: { start: drag.originStart, end: drag.originEnd, row: drag.originRow },
          grabOffsetTicks: drag.grabOffsetTicks,
          pointerTick: cell.tick,
          pointerRow: cell.row,
          stepTicks: stepTicks(),
          bypassSnap: alt,
          minRow: range.minRow,
          maxRow: range.maxRow,
        });
      const rowChanged = moved.row !== drag.row;
      drag.start = moved.start;
      drag.end = moved.end;
      drag.row = moved.row;
      if (rowChanged && drag.hit.event.data.kind !== "raw")
        emit("audition", drag.lane, data(moved.row, drag.lane, drag.hit.event.data));
    }
  } else if (drag.mode === "resize") {
    const resized = resizeSoundGridNote({
      start: drag.originStart,
      pointerTick: cell.tick,
      stepTicks: stepTicks(),
      bypassSnap: alt,
    });
    drag.start = resized.start;
    drag.end = resized.end;
  } else {
    if (
      !drag.moving &&
      dragExceedsThreshold({ originX: drag.originX, originY: drag.originY, x: cell.x, y: cell.y })
    )
      drag.moving = true;
    if (drag.moving) {
      const drawn = drawnSoundGridInterval({
        anchorStart: drag.originStart,
        pointerTick: cell.tick,
        stepTicks: stepTicks(),
        bypassSnap: alt,
      });
      drag.start = drawn.start;
      drag.end = drawn.end;
    }
  }
}
function move(event: PointerEvent): void {
  const cell = pointerCell(event);
  if (!cell) {
    if (!drag && hover) {
      hover = undefined;
      applyCursor();
      draw();
    }
    return;
  }
  const alt = event.altKey;
  if (drag && drag.pointer === event.pointerId) {
    if (
      !drag.moving &&
      dragExceedsThreshold({ originX: drag.originX, originY: drag.originY, x: cell.x, y: cell.y })
    )
      drag.moving = true;
    gestureFrame.schedule(() => {
      updateDrag(cell, alt);
      applyCursor();
      draw();
    });
    return;
  }
  if (drag) return;
  gestureFrame.schedule(() => {
    const hit = hitPoint(cell);
    hover = hit ? { id: hit.note.event.id, zone: hit.zone } : undefined;
    applyCursor();
    draw();
  });
}
function leave(event: PointerEvent): void {
  if (drag?.pointer === event.pointerId) return;
  hover = undefined;
  applyCursor();
  draw();
}
function cancelActiveDrag(): void {
  if (!drag) return;
  const active = drag;
  gestureFrame.cancel();
  drag = undefined;
  if (active.target.hasPointerCapture(active.pointer))
    active.target.releasePointerCapture(active.pointer);
  applyCursor();
  draw();
}
function cancelDrag(event: PointerEvent): void {
  if (!drag || drag.pointer !== event.pointerId) return;
  cancelActiveDrag();
}
function data(
  row: number,
  lane: number,
  base?: TimedSoundEvent["event"]["data"],
): SoundEventDataInput {
  if (base?.kind === "raw") return base;
  const attenuation = base && "attenuation" in base ? base.attenuation : 15 - props.volume;
  return lane === 3
    ? {
        kind: "noise",
        control: drums.value[row - pitchRows.value]?.control ?? 5,
        attenuation,
      }
    : { kind: "tone", note: rowLabel(row), attenuation };
}
function finish(event: PointerEvent): void {
  if (!drag || drag.pointer !== event.pointerId) return;
  move(event);
  gestureFrame.flush();
  try {
    finishEdit(event);
  } catch (cause) {
    emit("error", cause instanceof Error ? cause.message : String(cause));
  }
}
function finishEdit(event: PointerEvent): void {
  if (!drag) return;
  const edit = drag;
  cursorTick.value = edit.start;
  cursor.value = {
    step: Math.floor((edit.start * props.tempo * props.division) / 14400),
    row: edit.row,
  };
  drag = undefined;
  if ((event.currentTarget as HTMLCanvasElement).hasPointerCapture(event.pointerId))
    (event.currentTarget as HTMLCanvasElement).releasePointerCapture(event.pointerId);
  applyCursor();
  if (props.readOnly) return;
  if (edit.hit && edit.mode === "move" && !edit.moving)
    emit("edit", silenceSoundEvent(props.document, edit.hit.event.id));
  else if (edit.row < pitchRows.value + drums.value.length || edit.hit) {
    const changed =
      !edit.hit ||
      edit.start !== edit.originStart ||
      edit.end !== edit.originEnd ||
      edit.row !== edit.originRow;
    if (changed && (edit.mode !== "move" || edit.moving)) {
      const doc = edit.hit ? silenceSoundEvent(props.document, edit.hit.event.id) : props.document;
      const content = soundGridCommittedData({
        original: edit.hit?.event.data,
        replacement: data(edit.row, edit.lane, edit.hit?.event.data),
        rowChanged: edit.mode === "move" && edit.row !== edit.originRow,
      });
      emit("edit", setSoundInterval(doc, edit.lane, edit.start, edit.end - edit.start, content));
    }
  }
  describe();
  draw();
}
function key(event: KeyboardEvent): void {
  if (event.key === "Escape" && drag) {
    event.preventDefault();
    event.stopPropagation();
    cancelActiveDrag();
    return;
  }
  if (event.ctrlKey || event.metaKey) return;
  try {
    keyEdit(event);
  } catch (cause) {
    emit("error", cause instanceof Error ? cause.message : String(cause));
    event.preventDefault();
    event.stopPropagation();
  }
}
function keyEdit(event: KeyboardEvent): void {
  if (props.readOnly && ["Enter", "Delete", "Backspace"].includes(event.key)) {
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const { step, row } = cursor.value,
    note = hitAt(step, row, cursorTick.value);
  if (event.key === "Enter") {
    if (note) emit("edit", silenceSoundEvent(props.document, note.event.id));
    else if (row < pitchRows.value + drums.value.length)
      emit(
        "edit",
        setSoundInterval(
          props.document,
          cellLane(row),
          gridTick(step, props.tempo, props.division),
          gridTick(step + 1, props.tempo, props.division) -
            gridTick(step, props.tempo, props.division),
          data(row, cellLane(row)),
        ),
      );
  } else if (event.key === "Delete" || event.key === "Backspace") {
    if (note) emit("edit", silenceSoundEvent(props.document, note.event.id));
  } else if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
    const direction = event.key === "ArrowLeft" ? -1 : 1;
    if (event.shiftKey && note && !props.readOnly) {
      const length = Math.max(
        1,
        note.event.durationTicks +
          direction *
            (gridTick(step + 1, props.tempo, props.division) -
              gridTick(step, props.tempo, props.division)),
      );
      emit(
        "edit",
        setSoundInterval(
          silenceSoundEvent(props.document, note.event.id),
          note.event.lane,
          note.start,
          length,
          note.event.data,
        ),
      );
    } else {
      cursor.value.step = Math.max(0, Math.min(steps.value - 1, step + direction));
      cursorTick.value = undefined;
    }
  } else if (["ArrowUp", "ArrowDown"].includes(event.key))
    cursor.value.row = Math.max(
      0,
      Math.min(rows.value - 1, row + (event.key === "ArrowUp" ? -1 : 1) * (event.altKey ? 12 : 1)),
    );
  else return;
  if (["ArrowUp", "ArrowDown"].includes(event.key)) cursorTick.value = undefined;
  event.preventDefault();
  event.stopPropagation();
  const nextPageStart = Math.floor(cursor.value.step / 32) * 32;
  updatePageStart(nextPageStart);
  describe();
  draw();
  canvas.value?.parentElement?.scrollTo({
    left: Math.max(
      0,
      64 + (cursor.value.step - nextPageStart) * 26 - canvas.value.parentElement.clientWidth + 64,
    ),
    top: Math.max(
      0,
      24 + cursor.value.row * ROW_HEIGHT - canvas.value.parentElement.clientHeight + 28,
    ),
  });
}
watch(
  () => [
    props.document,
    props.tempo,
    props.division,
    props.voice,
    props.position,
    props.selected,
    props.pageStart,
  ],
  draw,
  { flush: "post" },
);
watch(
  () => props.document,
  () => {
    hover = undefined;
    updatePageStart(props.pageStart);
    describe();
  },
  { flush: "post" },
);
watch(
  () => props.voice,
  () => {
    if (props.voice === 3 && cursor.value.row < pitchRows.value) cursor.value.row = pitchRows.value;
    else if (
      props.voice < 3 &&
      cursor.value.row >= pitchRows.value &&
      cursor.value.row < pitchRows.value + drums.value.length
    )
      cursor.value.row = Math.max(0, high.value - 76);
    describe();
    draw();
  },
  { flush: "post" },
);
watch(
  () => props.position,
  (position) => {
    if (position > 0)
      updatePageStart(Math.floor((position * props.tempo * props.division) / 14400 / 32) * 32);
  },
);
onMounted(() => {
  const selected = notes.value.find((n) => n.event.id === props.selected);
  if (selected && selected.event.data.kind !== "rest") {
    cursor.value = {
      step: Math.floor((selected.start * props.tempo * props.division) / 14400),
      row: noteRow(selected),
    };
    cursorTick.value = selected.start;
    updatePageStart(Math.floor(cursor.value.step / 32) * 32);
  }
  applyCursor();
  draw();
  describe();
});
</script>
<template>
  <div class="sound-roll">
    <div class="tone-roll" :style="{ width: `${width}px` }">
      <canvas
        ref="canvas"
        data-testid="sound-grid"
        tabindex="0"
        :style="{ width: `${width}px`, height: `${toneHeight}px` }"
        :aria-label="VOCABULARY.grid.help"
        aria-describedby="sound-grid-keys"
        @pointerdown="down"
        @pointermove="move"
        @pointerup="finish"
        @pointercancel="cancelDrag"
        @pointerleave="leave"
        @lostpointercapture="cancelDrag"
        @contextmenu.prevent
        @keydown="key"
      />
    </div>
    <canvas
      ref="drumCanvas"
      data-testid="sound-drums"
      tabindex="0"
      :style="{ width: `${width}px`, height: `${drumHeight}px` }"
      :aria-label="VOCABULARY.drums.help"
      aria-describedby="sound-grid-keys"
      @pointerdown="down"
      @pointermove="move"
      @pointerup="finish"
      @pointercancel="cancelDrag"
      @pointerleave="leave"
      @lostpointercapture="cancelDrag"
      @contextmenu.prevent
      @keydown="key"
    />
  </div>
  <p class="sr-only" aria-live="polite" aria-atomic="true">{{ live }}</p>
  <p id="sound-grid-keys" class="sound-grid-help">
    Enter toggles a note. Drag a note to move it or its right edge to change length. Alt/Option +
    drag ignores snap. Shift + ← → changes length; Alt/Option + ↑ ↓ changes octave. Space plays.
  </p>
</template>
<style scoped>
.sound-roll {
  overflow: auto;
  background: var(--surface-sunken);
  border: 1px solid var(--hairline);
  border-radius: var(--radius-sm);
}
.tone-roll {
  overflow-y: auto;
  overflow-x: hidden;
  max-height: clamp(200px, calc(100dvh - 480px), 420px);
}
canvas {
  display: block;
  touch-action: none;
  cursor: crosshair;
}
canvas:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
.sound-grid-help {
  margin: var(--space-3) 0;
  font-size: var(--text-xs);
  color: var(--ink-2);
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
</style>
