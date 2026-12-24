<script setup lang="ts">
/**
 * The frame of every editor made of text and rows: a filter and actions in one bar on top, then
 * the content, with one sentence in its place while there is none. PICTURE, VIEW, SOUND and LOGIC
 * draw their own.
 */
import UiInput from "../../ui/UiInput.vue";

defineProps<{
  /** Names the filter. An editor without it has no filter. */
  filterLabel?: string | undefined;
  filterHelp?: string | undefined;
  empty?: string | undefined;
}>();
const filter = defineModel<string>("filter", { default: "" });
</script>

<template>
  <div class="editor-frame">
    <div v-if="filterLabel || $slots['actions']" class="editor-frame__bar">
      <UiInput
        v-if="filterLabel"
        v-model="filter"
        size="sm"
        class="editor-frame__filter"
        :aria-label="filterLabel"
        :placeholder="filterLabel"
        :title="filterHelp"
      />
      <slot name="actions" />
    </div>
    <div class="editor-frame__body">
      <p v-if="empty" class="editor-frame__empty">{{ empty }}</p>
      <slot />
    </div>
  </div>
</template>

<style scoped>
.editor-frame {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  background: var(--surface-0);
  color: var(--ink);
  font-size: var(--text-sm);
}
.editor-frame__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--hairline);
}
.editor-frame__filter {
  flex: 1 1 8rem;
  min-width: 0;
}
.editor-frame__body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: var(--space-4) var(--space-5);
}
.editor-frame__empty {
  margin: 0;
  color: var(--ink-3);
}
</style>
