<script setup lang="ts">
import { computed, watch, nextTick, useTemplateRef } from "vue";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";
const props = defineProps<{
  documentKey: string;
  source: string;
  readOnly?: boolean;
  location?: { start?: number; end?: number; serial: number } | undefined;
}>();
const emit = defineEmits<{ edit: [source: string]; typingEnd: [] }>();
/** The game's notes are the one document written in sentences. */
const notes = computed(() => props.documentKey === "notes");
const field = useTemplateRef("field");
watch(
  () => props.location,
  async (location) => {
    if (!location) return;
    await nextTick();
    field.value?.focus();
    field.value?.setSelectionRange(location.start ?? 0, location.end ?? 0);
  },
  { immediate: true },
);
</script>
<template>
  <textarea
    ref="field"
    class="workspace-document"
    :class="{ 'workspace-notes': notes }"
    :aria-label="notes ? 'Game notes' : documentLabel(documentKey)"
    :placeholder="notes ? 'Style, tone and rules for this game…' : undefined"
    :value="source"
    :readonly="readOnly"
    :spellcheck="notes"
    @input="!readOnly && emit('edit', ($event.target as HTMLTextAreaElement).value)"
    @blur="emit('typingEnd')"
  />
</template>
<style scoped>
.workspace-document {
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: var(--space-5);
  border: 0;
  resize: none;
  color: var(--ink);
  background: var(--surface-0);
  font: var(--text-sm) / 1.6 var(--font-mono);
}
.workspace-notes {
  font-family: var(--font-sans);
}
</style>
