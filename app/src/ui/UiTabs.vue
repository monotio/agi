<script setup lang="ts" generic="T extends string">
import { nextTick, useTemplateRef } from "vue";

/**
 * A horizontal tab strip. Arrow keys move and select the next enabled tab,
 * Home and End jump to the edges, and only the selected tab is in the tab
 * order. The panels stay owned by the caller.
 */
const {
  label,
  tabs,
  size = "md",
  block = false,
} = defineProps<{
  label: string;
  tabs: readonly {
    value: T;
    label: string;
    id?: string;
    controls?: string;
    disabled?: boolean;
    title?: string;
    testid?: string;
  }[];
  size?: "sm" | "md";
  /** Fill the container's width, the tabs sharing it equally. */
  block?: boolean;
}>();
const model = defineModel<T>({ required: true });
const tablist = useTemplateRef("tablist");

function move(step: number | "first" | "last"): void {
  const enabled = tabs.map((tab, index) => ({ tab, index })).filter(({ tab }) => !tab.disabled);
  if (enabled.length === 0) return;
  const current = enabled.findIndex(({ tab }) => tab.value === model.value);
  const next =
    step === "first"
      ? enabled[0]!
      : step === "last"
        ? enabled.at(-1)!
        : enabled[(current + step + enabled.length) % enabled.length]!;
  model.value = next.tab.value;
  void nextTick(() => {
    tablist.value
      ?.querySelector<HTMLButtonElement>(`[data-tab-index="${next.index}"]`)
      ?.focus({ preventScroll: true });
  });
}

function onKeydown(event: KeyboardEvent): void {
  const key = event.key;
  const step =
    key === "ArrowRight"
      ? 1
      : key === "ArrowLeft"
        ? -1
        : key === "Home"
          ? "first"
          : key === "End"
            ? "last"
            : undefined;
  if (step === undefined) return;
  event.preventDefault();
  event.stopPropagation();
  move(step);
}
</script>

<template>
  <div
    ref="tablist"
    role="tablist"
    :aria-label="label"
    class="ui-tabs"
    :class="[`ui-tabs--${size}`, { 'ui-tabs--block': block }]"
    @keydown="onKeydown"
  >
    <button
      v-for="(tab, index) in tabs"
      :key="tab.value"
      :id="tab.id"
      type="button"
      role="tab"
      class="ui-tabs__tab"
      :aria-selected="tab.value === model"
      :aria-controls="tab.controls"
      :tabindex="tab.value === model ? 0 : -1"
      :disabled="tab.disabled"
      :title="tab.title"
      :data-testid="tab.testid"
      :data-tab-index="index"
      @click="model = tab.value"
    >
      {{ tab.label }}
    </button>
  </div>
</template>

<style scoped>
.ui-tabs {
  display: inline-flex;
  gap: var(--space-0);
  padding: 3px;
  border: 1px solid var(--hairline);
  border-radius: var(--radius-lg);
  background: var(--surface-0);
}
.ui-tabs--block {
  display: flex;
  width: 100%;
  box-sizing: border-box;
}
.ui-tabs--block .ui-tabs__tab {
  flex: 1;
  justify-content: center;
  min-width: 0;
}
.ui-tabs__tab {
  display: inline-flex;
  align-items: center;
  min-height: calc(var(--control-h) - 8px);
  padding: 0 var(--space-4);
  border: 0;
  border-radius: var(--radius);
  color: var(--ink-2);
  background: transparent;
  font: var(--weight-semibold) var(--text-md) / 1 var(--font-sans);
  cursor: pointer;
}
.ui-tabs--sm .ui-tabs__tab {
  min-height: calc(var(--control-h-sm) - 8px);
  padding: 0 var(--space-3);
  font-size: var(--text-sm);
}
.ui-tabs__tab:hover:not(:disabled) {
  color: var(--ink);
}
.ui-tabs__tab[aria-selected="true"] {
  color: var(--ink);
  background: var(--surface-3);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.ui-tabs__tab:disabled {
  color: var(--ink-disabled);
  cursor: not-allowed;
}
</style>
