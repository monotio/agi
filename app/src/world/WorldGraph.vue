<script setup lang="ts">
/**
 * The room graph: rooms as small pictures and one line for each pair with exits between them, in
 * plain SVG. A graph library costs 60–200 kB and brings its own keys and its own idea of who owns
 * a room; here every room is a focusable element that can be dragged.
 *
 * Play's window and the Map tab in Create share it. A click selects a room, a double click opens it.
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  useId,
  useSlots,
  useTemplateRef,
  watch,
} from "vue";
import UiButton from "../ui/UiButton.vue";
import { frameTask } from "../ui/frameTask.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { useProjectLabels } from "../shell/useProjectLabels.ts";
import { numberedLabel } from "../../../src/logic/numberedLabels.ts";
import type { RoomGraphNode } from "../../../src/agent/roomMap.ts";
import { IMG_H, NODE_H, NODE_W, pairLines, type Point } from "./graphGeometry.ts";
import { useNodeThumbs } from "./nodeThumbs.ts";
import { useNodeDrag } from "./useNodeDrag.ts";

const { built = undefined } = defineProps<{
  /** The rooms that the game has. The others are drawn as not built. Without it all are there. */
  built?: Pick<ReadonlySet<number>, "has"> | undefined;
}>();
const emit = defineEmits<{ open: [room: number] }>();
const labels = useProjectLabels();
const map = useEngineApi().roomMap;
const { selected, currentRoom, storageError, unsaved } = map;
const graph = map.drawn;
const isBuilt = (room: number) => built?.has(room) ?? true;
/** Two maps can be on the page: Create stays behind the window in Play. */
const uid = useId();

const positions = computed(() => {
  void map.layoutVersion.value;
  return new Map(graph.value.nodes.map(({ room }) => [room, map.positionFor(room)]));
});
/** Every line ends at rooms of the graph. */
const posOf = (room: number): Point => positions.value.get(room) ?? { x: 0, y: 0 };

const lines = computed(() =>
  pairLines(
    graph.value.edges,
    posOf,
    graph.value.nodes.map(({ room }) => room),
  ),
);
/** The selected room's lines come last, over the others. */
const drawnLines = computed(() =>
  lines.value
    .map((line) => ({ ...line, own: line.a === selected.value || line.b === selected.value }))
    .sort((a, b) => Number(a.own) - Number(b.own)),
);

// ---- the view: which part of the world shows, and how large -------------------
//
// The pane scrolls an svg that covers `frame`. Until somebody zooms, pans or drags, the whole map
// fits the pane. After that, and when rooms come in after one was picked here, nothing moves by
// itself: the frame only grows, and the scroll position makes up for what it grows at the left and
// at the top.

interface Rect extends Point {
  readonly w: number;
  readonly h: number;
}
const PAD = 10;
/** The strip below the rooms where the button stands. */
const FOOT = useSlots()["default"] ? 40 : 0;
const scroller = useTemplateRef("scroller");
const zoom = ref(1);
const fitted = ref(true);
const pane = ref({ w: 0, h: 0 });
const frame = ref<Rect>({ x: 0, y: 0, w: 1, h: 1 });
/** Somebody picked a room on the map, so rooms that come in do not move it. */
let held = false;

const bounds = computed<Rect>(() => {
  const at = [...positions.value.values()];
  const middles = lines.value.map(({ middle }) => middle);
  if (!at.length) return { x: 0, y: 0, w: NODE_W, h: NODE_H };
  const x = Math.min(...at.map((p) => p.x), ...middles.map((p) => p.x)) - PAD;
  const y = Math.min(...at.map((p) => p.y), ...middles.map((p) => p.y)) - PAD;
  return {
    x,
    y,
    w: Math.max(...at.map((p) => p.x + NODE_W), ...middles.map((p) => p.x)) + PAD - x,
    h: Math.max(...at.map((p) => p.y + NODE_H), ...middles.map((p) => p.y)) + PAD - y,
  };
});

/** Every room, in the middle of at least the pane. */
function cover(scale: number): Rect {
  const { x, y, w, h } = bounds.value;
  const foot = FOOT / scale;
  const width = Math.max(w, pane.value.w / scale);
  const height = Math.max(h + foot, pane.value.h / scale);
  return { x: x - (width - w) / 2, y: y - (height - foot - h) / 2, w: width, h: height };
}

/** Show `next` at `scale`, with the world point `at` at `offset` in the pane. */
function show(next: Rect, scale: number, at: Point, offset: Point): void {
  frame.value = next;
  zoom.value = scale;
  void nextTick(() => {
    scroller.value?.scrollTo({
      left: (at.x - next.x) * scale - offset.x,
      top: (at.y - next.y) * scale - offset.y,
      behavior: "instant",
    });
  });
}

function fit(): void {
  fitted.value = true;
  const { w, h } = pane.value;
  if (!w || !h) return;
  const scale = Math.max(0.45, Math.min(w / bounds.value.w, (h - FOOT) / bounds.value.h, 1.25));
  // A map too large for its pane shows the selected room.
  const at = posOf(selected.value ?? currentRoom.value ?? 0);
  show(cover(scale), scale, { x: at.x + NODE_W / 2, y: at.y + NODE_H / 2 }, { x: w / 2, y: h / 2 });
}

/** The person has the view now. A map that fits its pane has nothing to take. */
function takeView(always = false): void {
  const el = scroller.value;
  if (!el) return;
  if (always || el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight)
    fitted.value = false;
}

watch(
  [bounds, pane],
  ([world, size], [, before]) => {
    const resized = size !== before;
    if (fitted.value && (resized || !held)) return fit();
    const el = scroller.value;
    if (!el || !size.w) return;
    const need = resized ? cover(zoom.value) : { ...world, h: world.h + FOOT / zoom.value };
    const old = frame.value;
    const x = Math.min(old.x, need.x);
    const y = Math.min(old.y, need.y);
    const w = Math.max(old.x + old.w, need.x + need.w) - x;
    const h = Math.max(old.y + old.h, need.y + need.h) - y;
    if (x === old.x && y === old.y && w === old.w && h === old.h) return;
    fitted.value = false;
    show({ x, y, w, h }, zoom.value, old, { x: -el.scrollLeft, y: -el.scrollTop });
  },
  { flush: "post" },
);

/** Zoom around a point of the pane, or around its middle. */
function setZoom(next: number, offset: Point = { x: pane.value.w / 2, y: pane.value.h / 2 }): void {
  const el = scroller.value;
  if (!el) return;
  fitted.value = false;
  const at = {
    x: frame.value.x + (el.scrollLeft + offset.x) / zoom.value,
    y: frame.value.y + (el.scrollTop + offset.y) / zoom.value,
  };
  const scale = Math.min(3, Math.max(0.15, next));
  show(cover(scale), scale, at, offset);
}
function zoomBy(step: 1 | -1 | "fit"): void {
  if (step === "fit") fit();
  else setZoom(step === 1 ? zoom.value * 1.25 : zoom.value / 1.25);
}

/** The zoom buttons name these keys. */
function onKeydown(ev: KeyboardEvent): void {
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  const step = ({ "+": 1, "=": 1, "-": -1, "0": "fit" } as const)[ev.key];
  if (step === undefined) return;
  ev.preventDefault();
  ev.stopPropagation();
  zoomBy(step);
}

const viewFrame = frameTask();
const nodeFrame = frameTask();
/** The zoom that the wheel has reached before the next frame shows it. */
let wheelZoom: number | undefined;

function onWheel(ev: WheelEvent): void {
  if (!ev.ctrlKey && !ev.metaKey) return takeView();
  ev.preventDefault();
  wheelZoom = (wheelZoom ?? zoom.value) * (ev.deltaY < 0 ? 1.2 : 1 / 1.2);
  const { left, top } = scroller.value!.getBoundingClientRect();
  viewFrame.schedule(() => {
    setZoom(wheelZoom!, { x: ev.clientX - left, y: ev.clientY - top });
    wheelZoom = undefined;
  });
}

let pan: { pointer: number; x: number; y: number; left: number; top: number } | undefined;
const panning = ref(false);
function onBackgroundDown(ev: PointerEvent): void {
  if (pan || ev.button !== 0) return;
  // A finger scrolls the pane as it scrolls a page.
  if (ev.pointerType === "touch") return takeView();
  const el = scroller.value;
  if (!el || (ev.target as Element).closest(".map-node")) return;
  pan = {
    pointer: ev.pointerId,
    x: ev.clientX,
    y: ev.clientY,
    left: el.scrollLeft,
    top: el.scrollTop,
  };
  panning.value = true;
  (ev.currentTarget as Element).setPointerCapture(ev.pointerId);
}
function onBackgroundMove(ev: PointerEvent): void {
  if (pan?.pointer !== ev.pointerId) return;
  // Released outside the window: the captured pointerup never arrived.
  if ((ev.buttons & 1) === 0) return endPan(ev);
  const left = pan.left - (ev.clientX - pan.x);
  const top = pan.top - (ev.clientY - pan.y);
  takeView();
  viewFrame.schedule(() => scroller.value?.scrollTo({ left, top, behavior: "instant" }));
}
function endPan(ev: PointerEvent): void {
  if (pan?.pointer !== ev.pointerId) return;
  viewFrame.flush();
  pan = undefined;
  panning.value = false;
}

/** The room that was picked on the map itself. It stays under the pointer for a second click. */
let picked: number | undefined;
function pick(room: number): void {
  picked = room;
  held = true;
  selected.value = room;
}
/** A room that is picked elsewhere comes into the pane. */
watch(selected, async (room) => {
  const here = room === picked;
  picked = undefined;
  await nextTick();
  const el = scroller.value;
  if (here || !el || room === undefined || !positions.value.has(room)) return;
  const at = posOf(room);
  const left = (at.x - frame.value.x) * zoom.value;
  const top = (at.y - frame.value.y) * zoom.value;
  const [w, h] = [NODE_W * zoom.value, NODE_H * zoom.value];
  if (
    left >= el.scrollLeft &&
    top >= el.scrollTop &&
    left + w <= el.scrollLeft + el.clientWidth &&
    top + h <= el.scrollTop + el.clientHeight - FOOT
  )
    return;
  el.scrollTo({
    left: left + w / 2 - el.clientWidth / 2,
    top: top + h / 2 - el.clientHeight / 2,
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
});

const drag = useNodeDrag({
  map: {
    previewNode: (room, x, y) => nodeFrame.schedule(() => map.previewNode(room, x, y)),
    moveNode(room, x, y) {
      nodeFrame.cancel();
      map.moveNode(room, x, y);
    },
  },
  cancelPreview(room, x, y) {
    nodeFrame.cancel();
    map.previewNode(room, x, y);
  },
  positionOf: (room) => positions.value.get(room),
  // A map that fits itself again would run away under the pointer.
  takeViewport: () => takeView(true),
  select: pick,
});

let sized: ResizeObserver | undefined;
onMounted(() => {
  const el = scroller.value!;
  sized = new ResizeObserver(() => {
    // The tab is hidden while another one shows, and comes back as it was.
    if (el.clientWidth) pane.value = { w: el.clientWidth, h: el.clientHeight };
  });
  sized.observe(el);
});
onBeforeUnmount(() => {
  sized?.disconnect();
  viewFrame.cancel();
  nodeFrame.cancel();
});

// ---- captions -------------------------------------------------------------------

/** Captions keep their size on screen while the map gets smaller, as far as their strip allows. */
const captionSize = computed(() =>
  Math.min(22, (zoom.value < 0.7 ? 10 : 11) / Math.min(1, zoom.value)),
);
const pen = document.createElement("canvas").getContext("2d")!;
const fontsReady = ref(false);
void document.fonts.ready.then(() => (fontsReady.value = true));
/** The room's name, cut to the width of its strip. */
function caption(node: RoomGraphNode): string {
  void fontsReady.value;
  const name = numberedLabel("room", node.room, { ...labels.value, name: node.title ?? "" });
  const space = NODE_W - 9 - (currentRoom.value === node.room ? 14 : 0);
  pen.font = `600 ${captionSize.value}px "AGI Geist", sans-serif`;
  const width = pen.measureText(name).width;
  if (width <= space) return name;
  let cut = Math.min(name.length - 1, Math.ceil((name.length * space) / width));
  while (cut > 1 && pen.measureText(`${name.slice(0, cut).trimEnd()}…`).width > space) cut--;
  return `${name.slice(0, cut).trimEnd()}…`;
}
const thumbs = useNodeThumbs(map, () => graph.value.nodes);
defineExpose({ zoomBy, zoom, fitted });
</script>

<template>
  <section
    class="map-pane"
    aria-label="Room graph"
    data-testid="map-graph-pane"
    @keydown="onKeydown"
  >
    <p v-if="storageError" class="map-pane__alert" role="alert" data-testid="map-error">
      {{ storageError }}
    </p>
    <p v-else-if="unsaved" class="map-pane__alert" role="alert" data-testid="map-unsaved">
      Map data is not saved yet.
      <UiButton size="sm" variant="ghost" @click="map.retrySave()">Retry</UiButton>
    </p>
    <div
      ref="scroller"
      class="map-scroll"
      :class="{ panning }"
      data-testid="map-graph-scroll"
      @wheel="onWheel"
    >
      <svg
        class="map-graph"
        :viewBox="`${frame.x} ${frame.y} ${frame.w} ${frame.h}`"
        :width="Math.floor(frame.w * zoom)"
        :height="Math.floor(frame.h * zoom)"
        role="group"
        aria-label="Rooms"
        data-testid="map-graph"
        @pointerdown="onBackgroundDown"
        @pointermove="onBackgroundMove"
        @pointerup="endPan"
        @pointercancel="endPan"
        @lostpointercapture="endPan"
      >
        <defs>
          <!-- An arrowhead does not take the colour of its line. -->
          <marker
            v-for="kind in ['rest', 'own']"
            :id="`${uid}-${kind}`"
            :key="kind"
            viewBox="0 0 10 10"
            refX="8"
            refY="5"
            markerWidth="4.5"
            markerHeight="4.5"
            orient="auto"
          >
            <path :class="`arrow--${kind}`" d="M 0 0 L 10 5 L 0 10 z" />
          </marker>
          <clipPath :id="`${uid}-clip`">
            <rect :width="NODE_W" :height="NODE_H" rx="7" />
          </clipPath>
        </defs>
        <path
          v-for="line in drawnLines"
          :key="line.key"
          class="way"
          :class="{ 'way--planned': !line.made, 'way--own': line.own }"
          :d="line.d"
          :marker-end="
            line.oneWay && map.experience.value === 'create'
              ? `url(#${uid}-${line.own ? 'own' : 'rest'})`
              : undefined
          "
          :data-testid="`map-way-${line.key}`"
        />
        <g
          v-for="node in graph.nodes"
          :key="node.room"
          class="map-node"
          :class="{ planned: !isBuilt(node.room), selected: selected === node.room }"
          :transform="`translate(${posOf(node.room).x} ${posOf(node.room).y})`"
          tabindex="0"
          role="button"
          :aria-pressed="selected === node.room"
          :aria-label="
            numberedLabel('room', node.room, { ...labels, name: node.title ?? '' }, 'option')
          "
          :aria-describedby="`${uid}-planned-${node.room} ${uid}-hero-${node.room}`"
          :data-testid="`map-node-${node.room}`"
          @click="pick(node.room)"
          @dblclick="emit('open', node.room)"
          @keydown="drag.onNodeKeydown($event, node.room)"
          @pointerdown="drag.onNodePointerDown($event, node.room)"
          @pointermove="drag.onNodePointerMove"
          @pointerup="drag.onNodePointerUp($event, node.room)"
          @pointercancel="drag.onNodePointerCancel"
          @lostpointercapture="drag.onNodePointerCancel"
        >
          <rect class="node-fill" :width="NODE_W" :height="NODE_H" rx="7" />
          <image
            v-if="thumbs.get(node.room)"
            class="node-thumb"
            :href="thumbs.get(node.room)"
            :width="NODE_W"
            :height="IMG_H"
            preserveAspectRatio="none"
            :clip-path="`url(#${uid}-clip)`"
          />
          <text
            v-else-if="!isBuilt(node.room)"
            :id="`${uid}-planned-${node.room}`"
            class="node-planned"
            :x="NODE_W / 2"
            :y="IMG_H / 2 + 6"
            :font-size="captionSize"
          >
            {{ node.planned ? "Planned" : "Not built" }}
          </text>
          <text class="node-label" x="5" :y="IMG_H + 15" :font-size="captionSize">
            {{ caption(node) }}
          </text>
          <circle
            v-if="currentRoom === node.room"
            class="node-hero"
            :cx="NODE_W - 10"
            :cy="IMG_H + 11"
            r="3.5"
            data-testid="map-hero"
          >
            <title :id="`${uid}-hero-${node.room}`">The hero is here</title>
          </circle>
          <rect class="node-box" :width="NODE_W" :height="NODE_H" rx="7" />
        </g>
      </svg>
    </div>
    <div v-if="FOOT" class="map-pane__corner"><slot /></div>
  </section>
</template>

<style scoped>
.map-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface-0);
}
.map-pane__alert {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-1) var(--space-4);
  color: var(--danger);
  font: var(--text-xs) / var(--leading) var(--font-sans);
}
.map-scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  cursor: grab;
}
.map-scroll.panning {
  cursor: grabbing;
}
.map-pane__corner {
  position: absolute;
  bottom: var(--space-3);
  left: var(--space-3);
}
.map-graph {
  display: block;
}
.map-node {
  cursor: pointer;
  outline: none;
}
.node-fill {
  fill: var(--surface-3);
}
.planned .node-fill {
  fill: var(--surface-1);
}
.node-box {
  fill: none;
  stroke: var(--hairline-strong);
  stroke-width: 1.5;
}
.planned .node-box {
  stroke: var(--ink-3);
  stroke-dasharray: 5 4;
}
.map-node:hover .node-box {
  stroke: var(--ink-3);
}
.map-node.selected .node-box {
  stroke: var(--action);
  stroke-width: 3;
}
.map-node:focus-visible .node-box {
  stroke: var(--focus);
  stroke-width: 3;
}
.node-thumb {
  image-rendering: pixelated;
  pointer-events: none;
}
.node-label,
.node-planned {
  font-family: var(--font-sans);
  pointer-events: none;
}
.node-label {
  fill: var(--ink);
  font-weight: var(--weight-semibold);
}
.planned .node-label {
  fill: var(--ink-2);
}
.node-planned {
  fill: var(--ink-3);
  text-anchor: middle;
}
.node-hero {
  fill: var(--ok);
}
.way {
  fill: none;
  stroke: var(--ink-disabled);
  stroke-width: 2.5;
}
.way--planned {
  stroke-dasharray: 5 5;
}
.way--own {
  stroke: var(--action);
}
.arrow--rest {
  fill: var(--ink-disabled);
}
.arrow--own {
  fill: var(--action);
}
</style>
