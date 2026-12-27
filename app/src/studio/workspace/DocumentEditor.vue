<script setup lang="ts">
import { computed, watch, nextTick, useTemplateRef } from "vue";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";
import { textChanges } from "../../project/projectTextMerge.ts";
import type { StepPlace } from "./useWorkspaceParts.ts";
const props = defineProps<{
  documentKey: string;
  source: string;
  readOnly?: boolean;
  location?: { start?: number; end?: number; serial: number; changed?: StepPlace } | undefined;
}>();
const emit = defineEmits<{ edit: [source: string]; typingEnd: [] }>();
/** The game's notes are the one document written in sentences. */
const notes = computed(() => props.documentKey === "notes");
const field = useTemplateRef("field");
watch(
  () => props.source,
  (source) => {
    const el = field.value;
    if (!el || el.value === source) return;
    const on = document.activeElement === el;
    for (const { start, end, text } of textChanges(el.value, source).reverse()) {
      const [s, e] = [el.selectionStart, el.selectionEnd];
      const push = on && start === end && s === start && (el.value[start - 1] ?? "\n") === "\n";
      el.setRangeText(text, start, end, push && s === e ? "end" : "preserve");
      if (push && s !== e) el.setSelectionRange(start + text.length, el.selectionEnd);
    }
  },
);
watch(
  () => props.location,
  async (location) => {
    if (!location) return;
    await nextTick();
    const { changed, start = changed?.offset ?? 0, end = start } = location;
    if (changed) reveal(changed.offset);
    // Focus opens a phone's keyboard, so it stays away unless the creator was writing.
    if (changed && !changed.focus) return;
    field.value?.focus({ preventScroll: !!changed });
    field.value?.setSelectionRange(start, end);
  },
  { immediate: true },
);
/** Scroll a place into view. A text field tells its height, so it holds the text up to there once. */
function reveal(offset: number): void {
  const area = field.value;
  if (!area) return;
  const { value, scrollTop, clientHeight } = area;
  area.style.height = "0";
  area.value = value.slice(0, offset);
  const bottom = area.scrollHeight;
  area.value = value;
  area.style.height = "";
  const seen = bottom > scrollTop && bottom <= scrollTop + clientHeight;
  area.scrollTop = seen ? scrollTop : bottom - clientHeight / 2;
}
/** A paste, a drop or a word put in by the keyboard is an Undo step of its own. */
function onInput(event: Event): void {
  if (props.readOnly) return;
  const alone = /^insert(?:From|Replacement)/.test((event as InputEvent).inputType);
  if (alone) emit("typingEnd");
  emit("edit", (event.target as HTMLTextAreaElement).value);
  if (alone) emit("typingEnd");
}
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
    @input="onInput"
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
