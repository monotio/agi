<script setup lang="ts">
import { useTemplateRef } from "vue";

/**
 * The one text field shell for input and textarea elements: a sunken surface,
 * comfortable or compact density, native v-model modifiers, and every other
 * attribute passed straight to the control so labels and tests address it.
 */
const { tag = "input", size = "md" } = defineProps<{
  tag?: "input" | "textarea";
  size?: "sm" | "md";
}>();
const model = defineModel<string | number | undefined>();
defineOptions({ inheritAttrs: false });
const control = useTemplateRef("control");
defineExpose({
  focus(): void {
    control.value?.focus();
  },
  select(): void {
    control.value?.select();
  },
  get element(): HTMLInputElement | HTMLTextAreaElement | null {
    return control.value;
  },
});
</script>

<template>
  <input
    v-if="tag === 'input'"
    ref="control"
    v-model="model"
    class="ui-input"
    :class="[`ui-input--${size}`]"
    v-bind="$attrs"
  />
  <textarea
    v-else
    ref="control"
    v-model="model"
    class="ui-input ui-input--area"
    :class="[`ui-input--${size}`]"
    v-bind="$attrs"
  ></textarea>
</template>

<style scoped>
.ui-input {
  width: 100%;
  min-height: var(--control-h);
  box-sizing: border-box;
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-sunken);
  font: var(--text-md) / var(--leading) var(--font-sans);
  transition: border-color var(--duration-fast) var(--ease-out);
}
.ui-input--sm {
  min-height: var(--control-h-sm);
  padding: var(--space-1) var(--space-3);
  font-size: var(--text-sm);
}
.ui-input--area {
  min-height: calc(var(--control-h) * 2);
  resize: vertical;
}
.ui-input--area.ui-input--sm {
  min-height: calc(var(--control-h-sm) * 2);
}
@media (pointer: coarse) {
  .ui-input:not(.ui-input--area) {
    min-height: var(--control-h-touch);
  }
}
.ui-input:hover:not(:disabled) {
  border-color: var(--ink-3);
}
.ui-input:disabled {
  color: var(--ink-disabled);
  cursor: not-allowed;
}
.ui-input::placeholder {
  color: var(--ink-3);
}
</style>
