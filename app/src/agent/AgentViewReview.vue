<script setup lang="ts">
import {
  computed,
  onMounted,
  onBeforeUnmount,
  reactive,
  ref,
  useTemplateRef,
  watch,
  watchEffect,
} from "vue";
import { colourTableForProfile } from "../../../src/runtime/colourTables.ts";
import type { AgiProfile } from "../../../src/runtime/profile.ts";
import type { ViewCel } from "../../../src/view/view.ts";
import UiButton from "../ui/UiButton.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import UiSelect from "../ui/UiSelect.vue";
import { stepViewReviewCel, viewReviewCelImage, viewReviewLoops } from "./viewReview.ts";
import type { ViewReviewSide } from "./viewReview.ts";

const props = defineProps<{
  resource: string;
  label: string | undefined;
  before: ViewReviewSide | undefined;
  after: ViewReviewSide;
  current: ViewReviewSide | undefined;
  profile: AgiProfile;
  navigation?: boolean | undefined;
  /** What the two sides are called; "Before" and "After" when omitted. */
  sideNames?: readonly [before: string, after: string] | undefined;
}>();
const emit = defineEmits<{ open: [target: { resource: string; loop: number; cel: number }] }>();

const root = useTemplateRef("root");
const stages = useTemplateRef("stages");
const loops = computed(() => viewReviewLoops(props.before, props.after));
const loopIndex = ref(0);
const loop = computed(() => loops.value[loopIndex.value]);
const selected = reactive({ before: 0, after: 0 });
const playing = ref(false);
const speed = ref(6);
const overlay = ref(false);
const palette = computed(() => colourTableForProfile(props.profile));
const beforeCel = computed(() => loop.value?.before?.[selected.before]);
const afterCel = computed(() => loop.value?.after?.[selected.after]);
const canOverlay = computed(
  () =>
    !!(
      beforeCel.value?.width &&
      beforeCel.value.height &&
      afterCel.value?.width &&
      afterCel.value.height
    ),
);
const canStep = computed(
  () => (loop.value?.before?.length ?? 0) > 1 || (loop.value?.after?.length ?? 0) > 1,
);
const hasEditorCel = computed(() => {
  return Boolean(afterCel.value && props.current?.loops[loopIndex.value]?.cels[selected.after]);
});
const frameRatio = computed(
  () => (2 * Math.max(1, loop.value?.width ?? 0)) / Math.max(1, loop.value?.height ?? 0),
);
const imageCache = computed(() => ({ palette: palette.value, urls: new Map<ViewCel, string>() }));

function stageImage(cel: ViewCel | undefined): string {
  if (!cel) return "";
  const { palette, urls } = imageCache.value;
  const cached = urls.get(cel);
  if (cached !== undefined) return cached;
  const url = viewReviewCelImage(cel, palette);
  if (urls.size === 12) urls.delete(urls.keys().next().value!);
  urls.set(cel, url);
  return url;
}
const frames = computed(() => ({
  before: stageImage(beforeCel.value),
  after: stageImage(afterCel.value),
}));
const sides = computed(() => {
  const keys = props.before ? (["before", "after"] as const) : (["after"] as const);
  return keys.map((key) => {
    const source = key === "before" ? props.before : props.after;
    const cels = loop.value?.[key];
    const title =
      key === "before"
        ? (props.sideNames?.[0] ?? "Before")
        : props.before
          ? (props.sideNames?.[1] ?? "After")
          : (props.sideNames?.[1] ?? "Preview");
    const empty =
      source?.status === "unreadable"
        ? "VIEW could not be read"
        : source?.status === "missing"
          ? "VIEW missing"
          : cels
            ? "No cels"
            : loops.value.length
              ? "Loop missing"
              : "No loops";
    return {
      key,
      title,
      empty,
      thumbs:
        cels?.map((cel) => {
          const scale = Math.min(1, 24 / (cel.width * 2), 20 / cel.height);
          return {
            src: viewReviewCelImage(cel, palette.value, true),
            width: 2 * cel.width * scale,
            height: cel.height * scale,
          };
        }) ?? [],
    };
  });
});

function selectLoop(index: number) {
  if (loopIndex.value === index) return;
  loopIndex.value = index;
  resetPlayback();
}
function resetPlayback() {
  playing.value = false;
  overlay.value = false;
  selected.before = 0;
  selected.after = 0;
}
watch(
  [loops, () => props.resource],
  ([next]) => {
    loopIndex.value = Math.max(
      0,
      next.findIndex(({ changed }) => changed),
    );
    resetPlayback();
  },
  { immediate: true },
);

function advance(direction: -1 | 1) {
  selected.before = stepViewReviewCel(selected.before, loop.value?.before?.length ?? 0, direction);
  selected.after = stepViewReviewCel(selected.after, loop.value?.after?.length ?? 0, direction);
}
function step(direction: -1 | 1) {
  playing.value = false;
  advance(direction);
}
function selectCel(side: keyof typeof selected, index: number) {
  playing.value = false;
  selected[side] = index;
}
function artSize(cel: ViewCel | undefined) {
  return cel && loop.value
    ? {
        width: `${(100 * cel.width) / loop.value.width}%`,
        height: `${(100 * cel.height) / loop.value.height}%`,
      }
    : undefined;
}
function openCel() {
  if (props.navigation && hasEditorCel.value)
    emit("open", { resource: props.resource, loop: loopIndex.value, cel: selected.after });
}

const onScreen = ref(false);
const pageVisible = ref(false);
function togglePlayback() {
  playing.value = !playing.value;
  if (playing.value && !onScreen.value) stages.value?.scrollIntoView({ block: "nearest" });
}

let observer: IntersectionObserver | undefined;
const updatePageVisibility = () => (pageVisible.value = document.visibilityState === "visible");
onMounted(() => {
  if (stages.value) {
    observer = new IntersectionObserver((entries) => {
      onScreen.value = entries.at(-1)?.isIntersecting === true;
    });
    observer.observe(stages.value);
  }
  updatePageVisibility();
  document.addEventListener("visibilitychange", updatePageVisibility);
});
onBeforeUnmount(() => {
  observer?.disconnect();
  document.removeEventListener("visibilitychange", updatePageVisibility);
});
watchEffect((cleanup) => {
  if (!playing.value || !onScreen.value || !pageVisible.value || !canStep.value) return;
  const timer = setInterval(() => advance(1), 1000 / speed.value);
  cleanup(() => clearInterval(timer));
});

function chooseWithKeys(event: KeyboardEvent) {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  if (!(event.target instanceof HTMLButtonElement) || !(event.currentTarget instanceof HTMLElement))
    return;
  const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
  const index = buttons.indexOf(event.target);
  const last = buttons.length - 1;
  const moves: Record<string, number | undefined> = {
    ArrowLeft: Math.max(0, index - 1),
    ArrowRight: Math.min(last, index + 1),
    Home: 0,
    End: last,
  };
  const next = moves[event.key];
  if (next === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  buttons[next]?.focus({ preventScroll: true });
  buttons[next]?.click();
}

// Reveal the selected button without moving the surrounding review panel.
watch(
  [root, loopIndex, () => selected.before, () => selected.after, sides],
  () => {
    for (const strip of root.value?.querySelectorAll<HTMLElement>(".view-review__strip") ?? []) {
      const active = strip.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (!active) continue;
      const inset = active.offsetLeft - strip.scrollLeft;
      const end = inset + active.offsetWidth;
      if (inset < 2) strip.scrollLeft += inset - 2;
      else if (end > strip.clientWidth - 2) strip.scrollLeft += end - strip.clientWidth + 2;
    }
  },
  { flush: "post" },
);
</script>

<template>
  <section ref="root" class="view-review" data-testid="agent-view-review" :aria-label="label">
    <h4 v-if="label">{{ label }}</h4>
    <div
      v-if="loops.length"
      role="group"
      aria-label="Loops"
      class="view-review__strip"
      @keydown="chooseWithKeys"
    >
      <UiButton
        v-for="(item, index) in loops"
        :key="index"
        size="sm"
        variant="ghost"
        :aria-pressed="loopIndex === index"
        :tabindex="loopIndex === index ? 0 : -1"
        :aria-label="`Loop ${index}${item.changed ? ' changed' : ''}`"
        :title="item.changed ? `Loop ${index} changed` : undefined"
        @click="selectLoop(index)"
        :class="{ 'view-review__changed': item.changed }"
        >Loop {{ index }}</UiButton
      >
    </div>
    <div
      ref="stages"
      class="view-review__stages"
      :class="{ 'view-review__stages--compare': before }"
      :style="{ '--frame-ratio': frameRatio }"
    >
      <figure v-for="side in sides" :key="side.key" class="view-review__side">
        <figcaption>
          {{ side.title }}
          <span v-if="side.thumbs.length"
            >{{ side.thumbs.length }} {{ side.thumbs.length === 1 ? "cel" : "cels" }}</span
          >
        </figcaption>
        <div class="view-review__stage view-review__checker">
          <div class="view-review__frame">
            <img
              v-if="frames[side.key]"
              :src="frames[side.key]"
              :alt="`${label ? label + ' ' : ''}${side.title}, loop ${loopIndex}, cel ${selected[side.key]}`"
              :style="artSize(loop?.[side.key]?.[selected[side.key]])"
            />
            <img
              v-if="side.key === 'after' && overlay && canOverlay"
              :src="frames.before"
              alt=""
              class="view-review__onion"
              :style="artSize(beforeCel)"
            />
          </div>
          <span v-if="!frames[side.key]" class="view-review__empty">{{
            side.thumbs.length ? "Empty cel" : side.empty
          }}</span>
        </div>
        <div class="view-review__meta">
          <template v-if="loop?.[side.key]?.[selected[side.key]]">
            <span>Cel {{ selected[side.key] }}</span>
            <span
              >{{ loop[side.key]![selected[side.key]]!.width }}×{{
                loop[side.key]![selected[side.key]]!.height
              }}</span
            >
          </template>
          <span v-else>0 cels</span>
        </div>
      </figure>
    </div>
    <div v-if="canStep || canOverlay" class="view-review__controls">
      <template v-if="canStep">
        <UiIconButton size="sm" icon="chevron-left" label="Previous cel" @click="step(-1)" />
        <UiButton
          size="sm"
          variant="primary"
          class="view-review__play"
          :icon="playing ? 'pause' : 'play'"
          :aria-label="playing ? 'Pause animation' : 'Play animation'"
          @click="togglePlayback"
          >{{ playing ? "Pause" : "Play" }}</UiButton
        >
        <UiIconButton size="sm" icon="chevron-right" label="Next cel" @click="step(1)" />
        <UiSelect v-model="speed" size="sm" aria-label="Animation speed">
          <option :value="3">3 fps</option>
          <option :value="6">6 fps</option>
          <option :value="12">12 fps</option>
        </UiSelect>
      </template>
      <UiButton
        v-if="before && loop?.before?.length && loop.after?.length"
        class="view-review__overlay"
        size="sm"
        variant="ghost"
        icon="layers"
        :title="`Overlay ${sideNames?.[0] ?? 'Before'} on ${sideNames?.[1] ?? 'After'}`"
        :aria-pressed="overlay"
        :disabled="!canOverlay"
        @click="overlay = !overlay"
        >Overlay</UiButton
      >
    </div>
    <div v-if="canStep || hasEditorCel" class="view-review__timeline" @focusin="playing = false">
      <template v-for="side in sides" :key="side.key">
        <template v-if="side.thumbs.length">
          <span>{{ before ? side.title : "Cels" }}</span>
          <div
            role="group"
            :aria-label="`${side.title} cels`"
            class="view-review__strip"
            @keydown="chooseWithKeys"
          >
            <button
              v-for="(thumb, index) in side.thumbs"
              :key="index"
              type="button"
              class="view-review__thumb view-review__checker"
              :aria-pressed="selected[side.key] === index"
              :aria-label="`Select ${before ? side.title + ' ' : ''}cel ${index}`"
              :title="`Cel ${index}`"
              :tabindex="selected[side.key] === index ? 0 : -1"
              @click="selectCel(side.key, index)"
            >
              <img
                v-if="thumb.src"
                :src="thumb.src"
                alt=""
                :width="thumb.width"
                :height="thumb.height"
              />
              <span v-else aria-hidden="true">{{ index }}</span>
            </button>
          </div>
          <UiIconButton
            v-if="
              side.key === 'after' &&
              navigation &&
              loop?.after?.length &&
              current?.loops[loopIndex]?.cels.length
            "
            size="sm"
            class="view-review__open"
            icon="external-link"
            :label="`Open loop ${loopIndex}, cel ${selected.after} in the VIEW editor`"
            :title="
              hasEditorCel ? 'Open this cel in the VIEW editor' : 'This cel is only in the proposal'
            "
            :disabled="!hasEditorCel"
            @click="openCel"
          />
        </template>
      </template>
    </div>
  </section>
</template>

<style scoped>
.view-review {
  display: grid;
  gap: var(--space-2);
  min-width: 0;
}
.view-review + .view-review {
  margin-top: var(--space-5);
}
.view-review__stages {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-3);
}
.view-review__stages--compare {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.view-review__side {
  display: grid;
  align-content: start;
  gap: var(--space-1);
  min-width: 0;
  margin: 0;
}
.view-review__side figcaption {
  display: flex;
  gap: var(--space-3);
  align-items: baseline;
  color: var(--ink);
  font-size: var(--text-sm);
  font-weight: var(--weight-semibold);
}
.view-review__side figcaption span {
  color: var(--ink-2);
  font-size: var(--text-xs);
  font-weight: var(--weight-medium);
}
.view-review__checker {
  background: repeating-conic-gradient(
      var(--background-light) 0% 25%,
      color-mix(in srgb, var(--background-light-alt), var(--background-light) 35%) 0% 50%
    )
    0 / 16px 16px;
}
.view-review__stage {
  --stage-height: 168px;
  display: grid;
  place-items: end center;
  position: relative;
  box-sizing: border-box;
  height: var(--stage-height);
  padding: var(--space-3);
  border-radius: var(--radius);
  color: var(--action-ink);
}
.view-review__frame {
  position: relative;
  width: min(100%, calc(var(--frame-ratio) * (var(--stage-height) - 2 * var(--space-3))));
  aspect-ratio: var(--frame-ratio);
}
.view-review__frame::before {
  position: absolute;
  inset: -1px -1px -1px;
  border-left: 1px solid var(--ink-disabled);
  border-bottom: 1px solid var(--ink-disabled);
  content: "";
}
.view-review__frame img {
  position: absolute;
  inset: auto auto 0 0;
  image-rendering: pixelated;
}
.view-review__onion {
  opacity: 0.55;
  pointer-events: none;
}
.view-review__empty {
  position: absolute;
  place-self: center;
  padding: var(--space-2);
  background: var(--background-light);
  border-radius: var(--radius-sm);
  font-size: var(--text-xs);
  text-align: center;
}
.view-review__meta {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0 var(--space-2);
  color: var(--ink-2);
  font: var(--text-xs) / var(--leading) var(--font-mono);
}
.view-review__strip {
  position: relative;
  display: flex;
  gap: var(--space-1);
  min-width: 0;
  overflow-x: auto;
  padding: var(--space-1);
  scrollbar-width: thin;
}
.view-review__strip > :deep(.ui-btn) {
  flex: none;
  padding-inline: var(--space-3);
}
.view-review__strip > :deep(.ui-btn[aria-pressed="true"]) {
  color: var(--action);
  background: var(--action-soft);
  border-color: var(--action-line);
}
.view-review__changed :deep(.ui-btn__label)::after {
  display: inline-block;
  width: var(--space-2);
  height: var(--space-2);
  margin-left: var(--space-1);
  border-radius: var(--radius-pill);
  background: var(--warn);
  vertical-align: middle;
  content: "";
}
.view-review__thumb {
  flex: none;
  display: grid;
  place-items: center;
  width: var(--control-h-sm);
  height: var(--control-h-sm);
  padding: 0;
  border: 2px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
  color: var(--action-ink);
  cursor: pointer;
}
.view-review__thumb:hover,
.view-review__thumb[aria-pressed="true"] {
  border-color: var(--action);
  box-shadow: 0 0 0 1px var(--action);
}
.view-review__thumb img {
  image-rendering: pixelated;
}
@media (pointer: coarse) {
  .view-review__thumb {
    width: var(--control-h-touch);
    height: var(--control-h-touch);
  }
}
.view-review__controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-1);
  padding-block: var(--space-1);
  border-block: 1px solid var(--hairline);
}
.view-review__play {
  min-width: 82px;
}
.view-review__overlay,
.view-review__play {
  padding-inline: var(--space-3);
}
.view-review__overlay[aria-pressed="true"] {
  color: var(--action);
  background: var(--action-soft);
  border-color: var(--action-line);
}
.view-review__overlay {
  margin-inline-start: auto;
}
.view-review__timeline > span {
  grid-column: 1;
}
.view-review__open {
  grid-column: 3;
}
.view-review__timeline {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: var(--space-0) var(--space-3);
  align-items: center;
  font-size: var(--text-xs);
  color: var(--ink-2);
}
@media (pointer: coarse) {
  .view-review__overlay :deep(svg) {
    display: none;
  }
}
</style>
