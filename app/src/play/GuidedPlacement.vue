<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from "vue";
import { guidedPlacement, dockPicturePoint } from "./guidedPlacement.ts";
import { celRgba } from "../render/palette.ts";
import { useGamePalette } from "../render/useGamePalette.ts";
import UiButton from "../ui/UiButton.vue";
const { picRow } = defineProps<{ picRow: number }>();
const root = useTemplateRef("root");
const placementPreview = useTemplateRef("placementPreview");
onMounted(() => root.value?.focus({ preventScroll: true }));
const dragging = ref(false);
let anchor: { x: number; y: number } | undefined;
let pointer: number | undefined;
const pointStyle = computed(() => {
  const value = guidedPlacement.value;
  const cel = value?.cel;
  return value
    ? {
        left: `${(value.x / 160) * 100}%`,
        top: `${((picRow * 8 + value.y + 1) / 200) * 100}%`,
        width: `${((cel?.width ?? 6) / 160) * 100}%`,
        height: `${((cel?.height ?? 12) / 200) * 100}%`,
      }
    : {};
});
const boxStyle = computed(() => {
  const box = guidedPlacement.value?.box;
  return box
    ? {
        left: `${(box.x1 / 160) * 100}%`,
        top: `${((picRow * 8 + box.y1) / 200) * 100}%`,
        width: `${((box.x2 - box.x1 + 1) / 160) * 100}%`,
        height: `${((box.y2 - box.y1 + 1) / 200) * 100}%`,
      }
    : {};
});
const palette = useGamePalette();
watch(
  [placementPreview, () => guidedPlacement.value?.cel, palette],
  () => {
    const canvas = placementPreview.value;
    const cel = guidedPlacement.value?.cel;
    if (!canvas || !cel) return;
    canvas.width = cel.width;
    canvas.height = cel.height;
    const image = new ImageData(cel.width, cel.height);
    celRgba(cel, image.data, undefined, palette.value);
    canvas.getContext("2d")?.putImageData(image, 0, 0);
  },
  { flush: "post", immediate: true },
);
let moveFrame = 0;
let pendingMove: { clientX: number; clientY: number } | null = null;

function applyMove(clientX: number, clientY: number): void {
  const value = guidedPlacement.value;
  const rect = root.value?.getBoundingClientRect();
  if (!value || !rect) return;
  const point = dockPicturePoint(clientX, clientY, rect, picRow);
  guidedPlacement.value =
    value.kind === "ego"
      ? { ...value, ...point }
      : {
          ...value,
          box: {
            x1: Math.min(anchor!.x, point.x),
            y1: Math.min(anchor!.y, point.y),
            x2: Math.max(anchor!.x, point.x),
            y2: Math.max(anchor!.y, point.y),
          },
        };
}

function cancelMoveFrame(): void {
  if (moveFrame !== 0) {
    cancelAnimationFrame(moveFrame);
    moveFrame = 0;
  }
  pendingMove = null;
}

function move(event: PointerEvent): void {
  if (!dragging.value || event.pointerId !== pointer) return;
  pendingMove = { clientX: event.clientX, clientY: event.clientY };
  if (moveFrame !== 0) return;
  moveFrame = requestAnimationFrame(() => {
    moveFrame = 0;
    const next = pendingMove;
    pendingMove = null;
    if (next && dragging.value) applyMove(next.clientX, next.clientY);
  });
}
function down(event: PointerEvent): void {
  if (event.button !== 0 || dragging.value) return;
  const rect = root.value!.getBoundingClientRect();
  anchor = dockPicturePoint(event.clientX, event.clientY, rect, picRow);
  pointer = event.pointerId;
  root.value!.setPointerCapture(pointer);
  dragging.value = true;
  applyMove(event.clientX, event.clientY);
  event.preventDefault();
}
function up(event: PointerEvent): void {
  if (event.pointerId !== pointer) return;
  cancelMoveFrame();
  applyMove(event.clientX, event.clientY);
  dragging.value = false;
  pointer = undefined;
}
function onLostCapture(): void {
  const pending = pendingMove;
  cancelMoveFrame();
  if (pending && dragging.value) applyMove(pending.clientX, pending.clientY);
  dragging.value = false;
  pointer = undefined;
}
onBeforeUnmount(cancelMoveFrame);
function finish(): void {
  const value = guidedPlacement.value;
  guidedPlacement.value = undefined;
  value?.done(value);
}
function cancel(): void {
  const value = guidedPlacement.value;
  guidedPlacement.value = undefined;
  value?.cancel();
}
function keys(event: KeyboardEvent): void {
  if (event.key === "Escape") {
    event.preventDefault();
    cancel();
  } else if (event.key === "Enter" && event.target === root.value) {
    event.preventDefault();
    finish();
  } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    const value = guidedPlacement.value!;
    const dx = Number(event.key === "ArrowRight") - Number(event.key === "ArrowLeft");
    const dy = Number(event.key === "ArrowDown") - Number(event.key === "ArrowUp");
    if (value.kind === "ego")
      guidedPlacement.value = {
        ...value,
        x: Math.max(0, Math.min(159, value.x + dx)),
        y: Math.max(0, Math.min(167, value.y + dy)),
      };
    else if (
      value.box.x1 + dx >= 0 &&
      value.box.x2 + dx <= 159 &&
      value.box.y1 + dy >= 0 &&
      value.box.y2 + dy <= 167
    )
      guidedPlacement.value = {
        ...value,
        box: {
          x1: value.box.x1 + dx,
          x2: value.box.x2 + dx,
          y1: value.box.y1 + dy,
          y2: value.box.y2 + dy,
        },
      };
  }
}
</script>
<template>
  <div
    ref="root"
    class="guided-placement"
    tabindex="0"
    role="group"
    :aria-label="guidedPlacement?.label"
    data-testid="guided-placement"
    @pointerdown.stop="down"
    @pointermove.stop="move"
    @pointerup.stop="up"
    @pointercancel.stop="up"
    @lostpointercapture="onLostCapture"
    @click.stop
    @keydown.stop="keys"
  >
    <img
      v-if="guidedPlacement?.background"
      :src="guidedPlacement.background"
      alt="Destination room"
      class="placement-room"
      :style="{ top: `${picRow * 4}%` }"
    />
    <canvas
      v-if="guidedPlacement?.kind === 'ego' && guidedPlacement.cel"
      ref="placementPreview"
      class="placement-preview"
      :style="pointStyle"
    />
    <span
      v-else-if="guidedPlacement?.kind === 'ego'"
      class="placement-preview placement-mark"
      :style="pointStyle"
      >✚</span
    >
    <span v-else class="placement-box" :style="boxStyle" />
    <!-- The picture is 21 text rows of 4% each. The bar starts a pixel below it, so that a press on
         the last line of the picture reaches the picture. -->
    <div
      class="placement-controls"
      :style="{ top: `calc(${(picRow + 21) * 4}% + 1px)` }"
      @pointerdown.stop
      @click.stop
    >
      <span class="placement-controls__label" :title="guidedPlacement?.label">{{
        guidedPlacement?.label
      }}</span>
      <UiButton size="sm" @click="finish">Done</UiButton>
      <UiButton size="sm" variant="ghost" @click="cancel">Cancel</UiButton>
    </div>
  </div>
</template>
<style scoped>
.guided-placement {
  position: absolute;
  inset: 0;
  z-index: 4;
  touch-action: none;
  cursor: crosshair;
  outline: 2px solid var(--action);
}
.placement-room {
  position: absolute;
  left: 0;
  width: 100%;
  height: 84%;
  image-rendering: pixelated;
}
.placement-preview {
  position: absolute;
  transform: translateY(-100%);
  opacity: 0.7;
  image-rendering: pixelated;
  pointer-events: none;
}
.placement-mark {
  color: var(--action);
}
.placement-box {
  position: absolute;
  border: 2px solid var(--action);
  background: var(--action-soft);
  box-sizing: border-box;
  pointer-events: none;
}
.placement-controls {
  position: absolute;
  left: 0;
  right: 0;
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  padding: var(--space-0) var(--space-2);
  background: var(--surface-1);
  border-top: 1px solid var(--hairline);
  color: var(--ink);
  font-size: var(--text-xs);
  cursor: default;
}
.placement-controls__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.placement-controls :deep(.ui-btn) {
  min-height: var(--control-h-xs);
  padding: 0 var(--space-2);
  font-size: var(--text-xs);
}
@media (pointer: coarse) {
  .placement-controls :deep(.ui-btn) {
    min-height: var(--control-h-touch);
    padding: 0 var(--space-3);
  }
}
</style>
