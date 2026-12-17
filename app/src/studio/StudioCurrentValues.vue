<script setup lang="ts">
import { VOCABULARY } from "../../../src/vocabulary.ts";
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import { priorityForY } from "../../../src/runtime/priority.ts";
import { EGA_COLOUR_NAMES } from "../../../src/studio/itemGroups.ts";
import UiButton from "../ui/UiButton.vue";
import UiExplain from "../ui/UiExplain.vue";
import StudioValuePicker from "./StudioValuePicker.vue";
import { LOCKED_PLANES, lockedPlanes, type LensUnlocks } from "./studioLocks.ts";
import { explain } from "./studioTerms.ts";
import type { PaletteAction, PaletteValues } from "./useStudioPalette.ts";
import { DEFAULT_BAND, type CurrentValues } from "./studioTools.ts";
import { CONTROL_VALUES, patternOn, priorityMeaning, type StudioLens } from "./studioView.ts";

/**
 * The tool rail's Visual and Priority swatches set new drawing values, or
 * recolour the selection in its current lens. Each swatch opens its picker. A
 * plane the lens locks says so, with Unlock for now. The Priority picker
 * offers the band under the cursor, the four control lines (wall, gate,
 * trigger, water) and the priority bands 4–15.
 * The picker opens to the
 * rail's left, over the Items panel and away from the picture, when that
 * column has room for it (focus mode hides it: then it opens to the right).
 */
const {
  active = true,
  lens,
  unlocks,
  values,
  paletteAction,
  frozen,
  cursorY = undefined,
} = defineProps<{
  active?: boolean;
  lens: StudioLens;
  unlocks: LensUnlocks;
  values: PaletteValues;
  paletteAction: PaletteAction;
  frozen: boolean;
  cursorY?: number | undefined;
}>();
const emit = defineEmits<{
  values: [patch: Partial<CurrentValues>];
  unlocks: [next: LensUnlocks];
}>();

const open = ref<"visual" | "priority">();
watch(
  () => [active, paletteAction, lens, frozen],
  () => {
    open.value = undefined;
  },
);
const target = computed(() => (paletteAction === "recolour" ? "selection" : "new shapes"));
function unavailable(plane: "visual" | "priority"): boolean {
  return (
    frozen ||
    paletteAction === "hint" ||
    (paletteAction === "recolour" && (plane === "visual" ? lens !== "visual" : lens === "visual"))
  );
}
const locked = computed(() => lockedPlanes(lens, unlocks));
const lockNote = (plane: "visual" | "priority"): string =>
  `${LOCKED_PLANES[plane]}. New shapes leave ${plane === "visual" ? "it as it is" : "them as they are"}.`;
function unlock(plane: "visual" | "priority"): void {
  emit("unlocks", { ...unlocks, [plane]: true });
  open.value = undefined;
}

const band = computed(() => (cursorY === undefined ? DEFAULT_BAND : priorityForY(cursorY)));
const priorityShown = computed(() => (values.priority === "band" ? band.value : values.priority));
const visualText = computed(() =>
  values.visual === undefined
    ? "Visual: mixed"
    : values.visual === null
      ? "Visual off"
      : `Visual ${values.visual}, ${EGA_COLOUR_NAMES[values.visual]}`,
);
const priorityText = computed(() => {
  const value = priorityShown.value;
  if (value === undefined) return "Priority: mixed";
  if (value === null) return `Priority: ${VOCABULARY.none.label}`;
  const meaning = `Priority ${value}, ${priorityMeaning(value)}`;
  return values.priority === "band" ? `${meaning} (the band under the cursor)` : meaning;
});

/** The picker's widest width, in CSS pixels (17rem), and viewport/rail gaps. */
const POP_MAX = 272;
const POP_GAP = 12;
const POP_EDGE = 8;
const root = useTemplateRef("root");
const pop = useTemplateRef("pop");
const visualBtn = useTemplateRef("visualBtn");
const priorityBtn = useTemplateRef("priorityBtn");
/** Fixed viewport coordinates for the teleported picker so .tool-rail never clips it. */
const popStyle = ref<Record<string, string>>({});

function removeWindowListeners(): void {
  window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  window.removeEventListener("resize", closeWithoutFocus);
  window.removeEventListener("scroll", onWindowScroll, true);
}
function closeWithoutFocus(): void {
  open.value = undefined;
}
function closeAndRestoreFocus(): void {
  const prev = open.value;
  open.value = undefined;
  if (!prev) return;
  void nextTick(() =>
    (prev === "visual" ? visualBtn.value : priorityBtn.value)?.focus({ preventScroll: true }),
  );
}
function onOutsidePointerDown(event: PointerEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (root.value?.contains(target) || pop.value?.contains(target)) return;
  if (target instanceof Element && target.closest(".ui-explain__pop")) return;
  closeWithoutFocus();
}
function onWindowScroll(event: Event): void {
  const target = event.target;
  if (target instanceof Node && pop.value?.contains(target)) return;
  closeWithoutFocus();
}
watch(open, (next) => {
  if (next) {
    window.addEventListener("pointerdown", onOutsidePointerDown, true);
    window.addEventListener("resize", closeWithoutFocus);
    window.addEventListener("scroll", onWindowScroll, true);
  } else removeWindowListeners();
});
onBeforeUnmount(removeWindowListeners);

function positionPop(): void {
  const anchor = (root.value?.closest(".tool-rail") ?? root.value)?.getBoundingClientRect();
  if (!anchor) return;
  const width = Math.min(POP_MAX, window.innerWidth - 2 * POP_EDGE);
  const left =
    anchor.right + POP_GAP + width <= window.innerWidth - POP_EDGE
      ? anchor.right + POP_GAP
      : Math.max(POP_EDGE, anchor.left - POP_GAP - width);
  const bottom = Math.max(
    POP_EDGE,
    window.innerHeight - Math.min(anchor.bottom, window.innerHeight - POP_EDGE),
  );
  popStyle.value = { left: `${left}px`, bottom: `${bottom}px`, width: `${width}px` };
  void nextTick(() => {
    if (!open.value || !pop.value) return;
    if (pop.value.getBoundingClientRect().top < POP_EDGE)
      popStyle.value = { left: `${left}px`, top: `${POP_EDGE}px`, width: `${width}px` };
  });
}

function focusPicker(): void {
  void nextTick(() => {
    if (!open.value || !pop.value) return;
    const choice =
      pop.value.querySelector<HTMLElement>('[aria-checked="true"]:not([disabled])') ??
      pop.value.querySelector<HTMLElement>("button:not([disabled])");
    choice?.focus({ preventScroll: true });
  });
}

function toggle(plane: "visual" | "priority"): void {
  if (unavailable(plane)) return;
  open.value = open.value === plane ? undefined : plane;
  if (open.value) {
    positionPop();
    focusPicker();
  }
}
function pick(patch: Partial<CurrentValues>): void {
  emit("values", patch);
  closeAndRestoreFocus();
}
</script>

<template>
  <div
    ref="root"
    class="values"
    data-testid="studio-current-values"
    @keydown.esc.stop="closeAndRestoreFocus"
  >
    <button
      ref="visualBtn"
      type="button"
      class="values__swatch"
      :class="{ 'is-off': values.visual === null, 'is-open': open === 'visual' }"
      :style="values.visual == null ? undefined : { background: `var(--agi-${values.visual})` }"
      :aria-label="`${target}: ${visualText}. Change`"
      :disabled="unavailable('visual')"
      :aria-expanded="open === 'visual'"
      :title="visualText"
      data-testid="studio-value-visual"
      :data-value="values.visual === undefined ? 'mixed' : (values.visual ?? 'off')"
      @click="toggle('visual')"
    >
      <span v-if="values.visual == null">{{ values.visual === undefined ? "mix" : "off" }}</span>
    </button>
    <span class="values__name" aria-hidden="true">Visual</span>
    <button
      ref="priorityBtn"
      type="button"
      class="values__swatch values__swatch--priority"
      :class="{ 'is-off': priorityShown === null, 'is-open': open === 'priority' }"
      :aria-label="`${target}: ${priorityText}. Change`"
      :disabled="unavailable('priority')"
      :aria-expanded="open === 'priority'"
      :title="priorityText"
      data-testid="studio-value-priority"
      :data-value="values.priority === undefined ? 'mixed' : (values.priority ?? 'off')"
      @click="toggle('priority')"
    >
      {{ priorityShown === undefined ? "mixed" : (priorityShown ?? VOCABULARY.none.label)
      }}<small v-if="values.priority === 'band'">here</small>
    </button>
    <span class="values__name"
      ><UiExplain
        term="drawing-priority"
        name="Priority"
        :says="VOCABULARY.drawingPriority.help"
        :technical="VOCABULARY.drawingPriority.technical"
        >Priority</UiExplain
      ></span
    >

    <Teleport to="body">
      <div
        v-if="open"
        ref="pop"
        class="values__pop"
        :style="popStyle"
        role="dialog"
        :aria-label="`${open === 'visual' ? 'Visual' : 'Priority'} for ${target}`"
        @keydown.esc.stop="closeAndRestoreFocus"
      >
        <p class="values__title">
          {{ open === "visual" ? "Visual" : "Priority" }} for {{ target }}
        </p>
        <template v-if="locked.includes(open)">
          <p class="values__note">{{ lockNote(open) }}</p>
          <UiButton size="sm" @click="unlock(open)">Unlock</UiButton>
        </template>
        <template v-else-if="open === 'visual'">
          <StudioValuePicker
            plane="visual"
            :label="`Visual for ${target}`"
            :value="values.visual"
            @pick="pick({ visual: $event })"
          />
        </template>
        <template v-else>
          <span v-if="lens === 'priority' && paletteAction === 'draw'" class="values__with">
            <button
              type="button"
              role="radio"
              class="values__control"
              :aria-checked="values.priority === 'band'"
              data-value="band"
              @click="pick({ priority: 'band' })"
            >
              <span>Match the band here · {{ band }}</span>
            </button>
            <UiExplain v-bind="explain('bands')" />
          </span>
          <p class="values__note values__with">
            Walls, water, triggers, gates <UiExplain v-bind="explain('walk-lines')" />
          </p>
          <div
            class="values__controls"
            role="radiogroup"
            :aria-label="`Wall, gate, trigger or water for ${target}`"
          >
            <button
              v-for="control in CONTROL_VALUES"
              :key="control.value"
              :title="`${control.help} ${control.technical}`"
              type="button"
              role="radio"
              class="values__control"
              :aria-checked="values.priority === control.value"
              :data-value="control.value"
              @click="pick({ priority: control.value })"
            >
              <svg viewBox="0 0 8 2" width="32" height="8" aria-hidden="true">
                <rect
                  v-for="x in 8"
                  :key="x"
                  :x="x - 1"
                  y="0"
                  width="1"
                  height="2"
                  :style="{
                    fill: `var(--agi-${control.colour})`,
                    opacity: patternOn(control.pattern, x - 1, 0) ? 1 : 0.45,
                  }"
                />
              </svg>
              <span>{{ control.value }} · {{ control.name }}</span>
            </button>
          </div>
          <StudioValuePicker
            plane="priority"
            :label="`Priority for ${target}`"
            :minimum="4"
            :value="values.priority === 'band' ? undefined : values.priority"
            @pick="pick({ priority: $event })"
          />
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.values {
  position: relative;
  display: grid;
  gap: var(--space-1);
  justify-items: center;
  max-width: 100%;
}
.values__swatch {
  display: grid;
  place-items: center;
  width: var(--control-h-sm);
  height: var(--control-h-sm);
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--ink);
  background: var(--surface-3);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
  font: var(--weight-semibold) var(--text-2xs) / 1 var(--font-mono);
  cursor: pointer;
}
.values__name {
  max-width: min(44px, 100%);
  text-align: center;
  margin-bottom: var(--space-1);
  color: var(--ink-3);
  font-size: var(--text-2xs);
}
.values__name :deep(.ui-explain--label) {
  max-width: 100%;
  overflow-wrap: anywhere;
}
/* A very short window keeps the rail's room for its tools: the swatches name themselves on hover. */
@media (max-height: 540px) {
  .values__name {
    max-width: 44px;
    text-align: center;
    display: none;
  }
}
.values__with {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.values__swatch small {
  font-size: var(--text-2xs);
  font-weight: var(--weight-medium);
  color: var(--ink-3);
}
.values__swatch:disabled {
  opacity: 0.35;
  cursor: default;
}
.values__swatch.is-off {
  color: var(--ink-3);
  background: var(--surface-2);
}
.values__swatch.is-open,
.values__swatch:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}
.values__pop {
  position: fixed;
  z-index: var(--z-popover);
  display: grid;
  gap: var(--space-2);
  box-sizing: border-box;
  max-height: calc(100vh - var(--space-4));
  overflow-y: auto;
  padding: var(--space-3);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--surface-1);
  box-shadow: var(--shadow-pop);
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.values__title {
  margin: 0;
  color: var(--ink-3);
  font-size: var(--text-2xs);
  font-weight: var(--weight-bold);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.values__note {
  margin: 0;
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.values__controls {
  display: grid;
  gap: var(--space-1);
}
.values__control {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--ink-2);
  background: transparent;
  font: inherit;
  font-size: var(--text-xs);
  text-align: left;
  cursor: pointer;
}
.values__control:hover {
  background: var(--surface-3);
}
.values__control[aria-checked="true"] {
  color: var(--action);
  background: var(--action-soft);
}
</style>
