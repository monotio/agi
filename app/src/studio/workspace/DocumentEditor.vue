<script setup lang="ts">
import { computed, onMounted, watch, nextTick, useTemplateRef } from "vue";
import { documentLabel } from "../../../../src/logic/numberedLabels.ts";
import { moveOffset, textChanges } from "../../project/projectTextMerge.ts";
import { mergePart } from "../../project/projectPartMerge.ts";
import { partBaseOf } from "../../project/projectPartDraftRule.ts";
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
let composing: string | undefined;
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
function heightAt(area: HTMLTextAreaElement, text: string, offset: number): number {
  area.style.height = "0";
  const head = text.slice(0, offset);
  area.value = !head || head.endsWith("\n") ? `${head}\u200b` : head;
  return area.scrollHeight;
}
/** Scroll a place into view. A text field tells its height, so it holds the text up to there once. */
function reveal(offset: number): void {
  const area = field.value;
  if (!area) return;
  const { value, scrollTop, clientHeight } = area;
  const bottom = heightAt(area, value, offset);
  area.value = value;
  area.style.height = "";
  if (bottom <= scrollTop || bottom > scrollTop + clientHeight)
    area.scrollTop = bottom - clientHeight / 2;
}
function syncField(next: string): void {
  const area = field.value;
  if (!area || area.value === next) return;
  const before = area.value;
  const edits = textChanges(before, next);
  const { selectionStart: s, selectionEnd: e, scrollTop, clientHeight } = area;
  const dir = area.selectionDirection ?? undefined;
  let scroll = scrollTop;
  if (clientHeight > 0) {
    const pad = Number.parseFloat(getComputedStyle(area).paddingBottom) || 0;
    const y = heightAt(area, before, s);
    const seen = y - pad > scrollTop && y - pad <= scrollTop + clientHeight;
    const above = seen
      ? undefined
      : edits.findLast((ed) => !ed.start || heightAt(area, before, ed.start) - pad <= scrollTop);
    const at = seen ? s : above?.end;
    if (at !== undefined) {
      const toY = heightAt(area, next, moveOffset(edits, at));
      scroll = Math.max(0, scrollTop + toY - (seen ? y : heightAt(area, before, at)));
    }
    area.style.height = "";
  }
  area.value = next;
  const start = moveOffset(edits, s);
  if (document.activeElement === area)
    area.setSelectionRange(start, s === e ? start : moveOffset(edits, e, false), dir);
  if (clientHeight > 0) area.scrollTop = scroll;
}
onMounted(() => (field.value!.value = props.source));
watch(
  () => props.source,
  (next) => composing === undefined && syncField(next),
);
function endComposition(): void {
  const from = composing;
  composing = undefined;
  const area = field.value;
  if (from === undefined || !area) return;
  if (props.source !== from) {
    const { verdict, content } = mergePart({
      key: props.documentKey,
      base: partBaseOf(from),
      typed: from,
      theirs: props.source,
      mine: area.value,
    });
    if (verdict !== "choose" && typeof content === "string") syncField(content);
  }
  if (!props.readOnly && area.value !== props.source) emit("edit", area.value);
}
/** A paste, a drop or a word put in by the keyboard is an Undo step of its own. */
function onInput(event: Event): void {
  if (props.readOnly || composing !== undefined) return;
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
    :readonly="readOnly"
    :spellcheck="notes"
    @compositionstart="composing = field?.value ?? ''"
    @compositionend="endComposition"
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
