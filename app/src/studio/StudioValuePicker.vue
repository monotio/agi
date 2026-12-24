<script setup lang="ts">
import { priorityMeaning } from "./studioView.ts";

/**
 * A selection's priority: the values 0–15 (0–3 are walk lines, named on their
 * tooltips), plus "off", which stops it drawing priority. A radio group;
 * `value` undefined means the selection draws several values and none is checked.
 */
const {
  value,
  label,
  disabled = false,
} = defineProps<{
  value: number | null | undefined;
  label: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{ pick: [value: number | null] }>();

const options = Array.from({ length: 16 }, (_, value) => ({
  value,
  name: `Priority ${value}, ${priorityMeaning(value)}${value < 4 ? " walk line" : ""}`,
}));

function pick(next: number | null): void {
  if (!disabled && next !== value) emit("pick", next);
}
</script>

<template>
  <div
    class="value-picker"
    role="radiogroup"
    :aria-label="label"
    :aria-disabled="disabled || undefined"
  >
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      role="radio"
      class="value-picker__cell"
      :class="{ 'is-control': option.value < 4 }"
      :aria-checked="value === option.value"
      :aria-label="option.name"
      :title="option.name"
      :disabled="disabled"
      :data-value="option.value"
      @click="pick(option.value)"
    >
      {{ option.value }}
    </button>
    <button
      type="button"
      role="radio"
      class="value-picker__cell value-picker__off"
      :aria-checked="value === null"
      aria-label="Priority off: draw no priority"
      title="Off: draw no priority"
      :disabled="disabled"
      data-value="off"
      @click="pick(null)"
    >
      off
    </button>
  </div>
</template>

<style scoped>
.value-picker {
  display: grid;
  grid-template-columns: repeat(9, minmax(0, 1fr));
  gap: var(--space-1);
}
.value-picker__cell {
  min-width: 0;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--ink-2);
  background: var(--surface-3);
  font: var(--text-2xs) var(--font-mono);
  cursor: pointer;
}
.value-picker__cell.is-control {
  background: var(--surface-2);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.value-picker__cell:hover:not(:disabled) {
  color: var(--ink);
  box-shadow: inset 0 0 0 1px var(--action-line);
}
.value-picker__cell[aria-checked="true"] {
  color: var(--action-ink);
  background: var(--action);
  font-weight: var(--weight-bold);
  box-shadow:
    0 0 0 2px var(--surface-1),
    0 0 0 3px var(--action);
}
.value-picker__cell:disabled {
  cursor: not-allowed;
  opacity: 0.35;
}
.value-picker__off {
  grid-column: span 2;
  color: var(--ink-2);
  background: var(--surface-2);
  font-family: var(--font-sans);
}
.value-picker__cell:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 1px;
}
</style>
