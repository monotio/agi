<script setup lang="ts">
import ActionMenu from "../ui/ActionMenu.vue";
import UiButton from "../ui/UiButton.vue";
import UiExplain from "../ui/UiExplain.vue";
import UiIcon from "../ui/UiIcon.vue";
import UiSegmented from "../ui/UiSegmented.vue";
import UiSelect from "../ui/UiSelect.vue";
import { explain } from "./studioTerms.ts";
import { CONTROL_VALUES, type StudioLens, type StudioViewMode } from "./studioView.ts";
import type { PriorityFilter } from "./studioView.ts";

/**
 * The Priority lens's view toggles, docked at the right of the options bar:
 * how the layers show (blended over the picture, split beside it, or alone),
 * what of priority shows (all, the priority bands, the control lines, or one
 * value), and the band lines. The Visual lens shows only its layer and needs
 * none of them. Short of room (`fold` 3 and up) they all fold into one View
 * menu, which offers the three main filters.
 */
const { lens, fold = 0 } = defineProps<{ lens: StudioLens; fold?: number }>();
const mode = defineModel<StudioViewMode>("mode", { required: true });
const bands = defineModel<boolean>("bands", { required: true });
const filter = defineModel<PriorityFilter>("filter", { required: true });

const MODES = [
  { value: "blend", label: "Blend", title: "Priority over the picture" },
  { value: "split", label: "Split", title: "The picture and its priority side by side" },
  { value: "priority", label: "Alone", title: "Priority by itself" },
] as const;
/** What of priority shows; the select also offers each single value. */
const SHOWS = [
  { value: "all", label: "All priority" },
  { value: "bands", label: "Priority bands" },
  { value: "controls", label: "Walls, water, triggers, gates" },
] as const;
</script>

<template>
  <div v-if="lens !== 'visual'" class="view-bar" role="toolbar" aria-label="View">
    <ActionMenu v-if="fold >= 3" label="View" button-size="sm">
      <button
        v-for="choice in MODES"
        :key="choice.value"
        type="button"
        role="menuitemradio"
        :aria-checked="mode === choice.value"
        @click="mode = choice.value"
      >
        <UiIcon name="check" :size="16" class="view-more__check" />{{ choice.label }}
      </button>
      <div role="separator"></div>
      <button
        v-for="choice in SHOWS"
        :key="choice.value"
        type="button"
        role="menuitemradio"
        :aria-checked="filter === choice.value"
        @click="filter = choice.value"
      >
        <UiIcon name="check" :size="16" class="view-more__check" />{{ choice.label }}
      </button>
      <div role="separator"></div>
      <button type="button" role="menuitemcheckbox" :aria-checked="bands" @click="bands = !bands">
        <UiIcon name="check" :size="16" class="view-more__check" />Band lines
      </button>
    </ActionMenu>
    <UiSegmented v-else v-model="mode" size="sm" label="Picture view" :options="MODES" />
    <UiSelect
      v-if="fold < 3"
      v-model="filter"
      size="sm"
      aria-label="Show priority"
      data-testid="priority-filter"
    >
      <option v-for="choice in SHOWS" :key="choice.value" :value="choice.value">
        {{ choice.label }}
      </option>
      <optgroup label="One value">
        <option v-for="control in CONTROL_VALUES" :key="control.value" :value="control.value">
          {{ control.name }}
        </option>
        <option v-for="band in 12" :key="band + 3" :value="band + 3">Band {{ band + 3 }}</option>
      </optgroup>
    </UiSelect>
    <template v-if="fold < 3">
      <UiButton
        variant="ghost"
        class="view-bar__toggle"
        :aria-pressed="bands"
        @click="bands = !bands"
      >
        Band lines
      </UiButton>
      <UiExplain v-bind="explain('bands')" />
    </template>
  </div>
</template>

<style scoped>
.view-bar {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.view-bar :deep(.ui-seg) {
  border: 0;
  background: transparent;
}
.view-bar :deep(.ui-seg__item) {
  min-height: calc(var(--bar-control) - 8px);
  font-weight: var(--weight-bold);
}
.view-bar__toggle {
  min-height: var(--bar-control);
  padding: 0 var(--space-3);
  font-size: var(--text-sm);
}
[aria-checked="false"] > .view-more__check {
  visibility: hidden;
}
.view-bar__toggle[aria-pressed="true"] {
  color: var(--action);
  background: var(--action-soft);
}
</style>
