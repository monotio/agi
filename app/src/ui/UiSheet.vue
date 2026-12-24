<script setup lang="ts">
import { nextTick, useTemplateRef, watch } from "vue";
import { returnFocusTarget } from "./returnFocus.ts";
import UiIconButton from "./UiIconButton.vue";

/**
 * An edge-docked sheet inside a positioned host. The header stays above the
 * scrolling body, its × reads Close, and focus moves into the sheet as it
 * opens, so Escape dismisses it at once. Dismissal returns focus to the
 * control that opened it. A host can drag the sheet through the header pointer
 * events, and can replace restoration with a function when the opening control
 * itself disappears.
 */
const {
  title,
  edge = "right",
  density = "comfortable",
  closeTestid = undefined,
  closeLabel = "Close",
  headerTestid = undefined,
  restoreFocus = true,
  flush = false,
  headerTitle = undefined,
} = defineProps<{
  title: string;
  edge?: "left" | "right" | "top" | "bottom";
  density?: "comfortable" | "compact";
  closeTestid?: string | undefined;
  closeLabel?: string;
  headerTestid?: string | undefined;
  restoreFocus?: boolean | (() => HTMLElement | null);
  flush?: boolean;
  /** Tooltip over the dragging or resizing header. */
  headerTitle?: string | undefined;
}>();
const emit = defineEmits<{
  closed: [];
  "header-pointerdown": [event: PointerEvent];
  "header-pointermove": [event: PointerEvent];
  "header-pointerup": [event: PointerEvent];
  "header-pointercancel": [event: PointerEvent];
}>();
const open = defineModel<boolean>("open", { required: true });
const sheet = useTemplateRef("sheet");
let returnFocus: HTMLElement | null = null;

watch(
  open,
  async (value, was) => {
    if (value) {
      returnFocus = returnFocusTarget();
      // A sheet that is open as the page around it appears leaves the keyboard to that page.
      if (was === undefined) return;
      await nextTick();
      sheet.value?.focus({ preventScroll: true });
    } else if (was) {
      restore();
      returnFocus = null;
    }
  },
  { immediate: true },
);

function restore(): void {
  if (restoreFocus === false) return;
  const target = typeof restoreFocus === "function" ? restoreFocus() : returnFocus;
  if (target?.isConnected) target.focus({ preventScroll: true });
}

function close(): void {
  if (!open.value) return;
  open.value = false;
  restore();
  emit("closed");
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}

defineOptions({ inheritAttrs: false });
defineExpose({
  get element(): HTMLElement | null {
    return sheet.value;
  },
});
</script>

<template>
  <aside
    v-if="open"
    ref="sheet"
    class="ui-sheet"
    :class="[`ui-sheet--${edge}`, `ui-sheet--${density}`]"
    :aria-label="title"
    tabindex="-1"
    v-bind="$attrs"
    @keydown="onKeydown"
  >
    <header
      class="ui-sheet__head"
      :title="headerTitle"
      :data-testid="headerTestid"
      @pointerdown="emit('header-pointerdown', $event)"
      @pointermove="emit('header-pointermove', $event)"
      @pointerup="emit('header-pointerup', $event)"
      @pointercancel="emit('header-pointercancel', $event)"
    >
      <div class="ui-sheet__heading">
        <slot name="heading">
          <h2 class="ui-sheet__title">{{ title }}</h2>
        </slot>
      </div>
      <div v-if="$slots['actions']" class="ui-sheet__actions"><slot name="actions" /></div>
      <UiIconButton
        icon="x"
        :label="closeLabel"
        size="sm"
        :data-testid="closeTestid"
        @click="close"
      />
    </header>
    <div class="ui-sheet__body" :class="{ 'ui-sheet__body--flush': flush }"><slot /></div>
  </aside>
</template>

<style scoped>
.ui-sheet {
  position: absolute;
  z-index: var(--z-dock);
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  overflow: hidden;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-pop);
  font: var(--text-md) / var(--leading) var(--font-sans);
  /* Focus rests here only as the sheet opens; its controls draw their own ring. */
  outline: 0;
}
.ui-sheet--left,
.ui-sheet--right {
  top: 0;
  bottom: 0;
  width: min(380px, 100%);
}
.ui-sheet--left {
  left: 0;
}
.ui-sheet--right {
  right: 0;
}
.ui-sheet--top,
.ui-sheet--bottom {
  right: 0;
  left: 0;
  max-height: 100%;
}
.ui-sheet--top {
  top: 0;
}
.ui-sheet--bottom {
  bottom: 0;
}
.ui-sheet__head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--hairline);
  background: var(--surface-2);
}
.ui-sheet--compact .ui-sheet__head {
  padding: var(--space-2) var(--space-2) var(--space-2) var(--space-3);
}
.ui-sheet__heading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  margin-right: auto;
}
.ui-sheet__title {
  margin: 0;
  overflow: hidden;
  font: var(--weight-semibold) var(--text-lg) / var(--leading-tight) var(--font-sans);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ui-sheet--compact .ui-sheet__title {
  font-size: var(--text-sm);
}
.ui-sheet__actions {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  min-width: 0;
}
.ui-sheet__body {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-height: 0;
  overflow: auto;
  padding: var(--space-5);
}
.ui-sheet--compact .ui-sheet__body {
  padding: var(--space-3);
  font-size: var(--text-sm);
}
.ui-sheet__body.ui-sheet__body--flush {
  padding: 0;
}
</style>
