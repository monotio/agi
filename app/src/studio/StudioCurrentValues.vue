<script setup lang="ts">
import { VOCABULARY } from "../../../src/vocabulary.ts";
import { computed } from "vue";
import { priorityForY } from "../../../src/runtime/priority.ts";
import { EGA_COLOUR_NAMES } from "../../../src/studio/itemGroups.ts";
import type { PicturePlane } from "../../../src/studio/pictureQuery.ts";
import UiButton from "../ui/UiButton.vue";
import UiExplain from "../ui/UiExplain.vue";
import { LOCKED_PLANES, lockedPlanes, type LensUnlocks } from "./studioLocks.ts";
import { DEFAULT_BAND, type CurrentValues } from "./studioTools.ts";
import { CONTROL_VALUES, priorityMeaning, type StudioLens } from "./studioView.ts";
import type { PaletteAction, PaletteValues } from "./useStudioPalette.ts";
import PaletteStrip from "./workspace/PaletteStrip.vue";

/**
 * The colour row under the picture: the editor's one place to pick a colour or
 * a priority, always there and always the same height. The Visual and Priority
 * swatches show what new shapes draw with, or what the selection draws, and
 * choose which of the two the row offers. A plane the lens locks says so
 * there, with Unlock for now.
 */
const {
  lens,
  unlocks,
  values,
  paletteAction,
  frozen,
  cursorY = undefined,
} = defineProps<{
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
const plane = defineModel<PicturePlane>("plane", { required: true });

const target = computed(() => (paletteAction === "recolour" ? "Selection" : "New shapes"));
const locked = computed(() => lockedPlanes(lens, unlocks).includes(plane.value));
const lockNote = computed(() => {
  const note = `${LOCKED_PLANES[plane.value]}.`;
  if (paletteAction === "recolour") return note;
  return `${note} New shapes leave ${plane.value === "visual" ? "it as it is" : "them as they are"}.`;
});

const band = computed(() => (cursorY === undefined ? DEFAULT_BAND : priorityForY(cursorY)));
const priorityShown = computed(() => (values.priority === "band" ? band.value : values.priority));
/** The words under a priority: "here" for the band under the cursor, or the control line's name. */
const priorityWord = computed(() =>
  values.priority === "band" ? "here" : CONTROL_VALUES[priorityShown.value ?? -1]?.name,
);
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
  if (values.priority === "band") return `Priority ${value} here, the band under the cursor`;
  return `Priority ${value}${priorityWord.value ? " " : ", "}${priorityMeaning(value)}`;
});
</script>

<template>
  <div class="values" data-testid="studio-current-values">
    <span class="values__plane">
      <button
        type="button"
        class="values__swatch"
        :style="values.visual == null ? undefined : { background: `var(--agi-${values.visual})` }"
        :aria-label="`${target}: ${visualText}`"
        :aria-pressed="plane === 'visual'"
        :title="visualText"
        data-testid="studio-value-visual"
        :data-value="values.visual === undefined ? 'mixed' : (values.visual ?? 'off')"
        @click="plane = 'visual'"
      >
        <template v-if="values.visual == null">{{
          values.visual === undefined ? "mixed" : "off"
        }}</template>
      </button>
      <span class="values__name" aria-hidden="true">Visual</span>
    </span>
    <span class="values__plane">
      <button
        type="button"
        class="values__swatch"
        :aria-label="`${target}: ${priorityText}`"
        :aria-pressed="plane === 'priority'"
        :title="priorityText"
        data-testid="studio-value-priority"
        :data-value="values.priority === undefined ? 'mixed' : (values.priority ?? 'off')"
        @click="plane = 'priority'"
      >
        {{ priorityShown === undefined ? "mixed" : (priorityShown ?? VOCABULARY.none.label) }}
        <small v-if="priorityWord">{{ priorityWord }}</small>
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
    </span>
    <p v-if="locked" class="values__note">
      {{ lockNote }}
      <UiButton size="sm" @click="emit('unlocks', { ...unlocks, [plane]: true })">Unlock</UiButton>
    </p>
    <PaletteStrip
      v-else
      full
      :plane
      :value="values[plane]"
      :band="lens === 'priority' && paletteAction === 'draw' ? band : undefined"
      :disabled="frozen"
      @choose="emit('values', { [plane]: $event })"
    />
  </div>
</template>

<style scoped>
.values {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  box-sizing: border-box;
  min-width: 0;
  height: 36px;
  padding: 0 var(--space-3);
}
.values__plane {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.values__swatch {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  box-sizing: border-box;
  width: 64px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--ink);
  background: var(--surface-3);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
  font: var(--weight-semibold) var(--text-2xs) / 1 var(--font-mono);
  cursor: pointer;
}
.values__swatch small {
  font: var(--weight-medium) var(--text-2xs) / 1 var(--font-sans);
}
.values__swatch[aria-pressed="true"] {
  outline: 2px solid var(--action);
  outline-offset: 1px;
}
.values__swatch:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
/* Priority's name opens its help, so it is as high as the smallest target a finger can hit. */
.values__name {
  color: var(--ink-3);
  font-size: var(--text-2xs);
  line-height: 24px;
}
.values__note {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 var(--space-3);
  margin: 0;
  color: var(--ink-3);
  font-size: var(--text-xs);
}
/* Short of width, the names go under the swatches and the choices stand in two rows. */
@container palette-row (max-width: 800px) {
  .values {
    height: 64px;
    padding: 0 var(--space-2);
  }
  .values__plane {
    flex-direction: column;
    gap: 0;
  }
  .values__swatch {
    flex-direction: column;
    gap: var(--space-0);
    width: 48px;
    height: 32px;
  }
}
/* On a phone the two pens stand over each other, so the colours are as large as a key to type on. */
@media (max-width: 600px), (max-width: 959px) and (max-height: 440px) {
  .values {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    gap: 0 var(--space-3);
    height: auto;
    padding: var(--space-2) var(--space-2) 0;
  }
  .values > :last-child {
    grid-area: 1 / 2 / 3 / 3;
  }
  .values__swatch {
    flex-direction: row;
    gap: var(--space-1);
    width: 52px;
    height: 24px;
  }
}
</style>
