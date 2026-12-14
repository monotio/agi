<script setup lang="ts">
import { onBeforeUnmount, useTemplateRef, watch } from "vue";

/**
 * A small anchored popup. The caller positions it inside a positioned host;
 * the primitive owns the raised surface and dismisses on Escape or an outside
 * click. Capture listeners cannot see the opening click, whose capture phase
 * has already passed when the popover opens.
 */
const emit = defineEmits<{ closed: [] }>();
const open = defineModel<boolean>("open", { required: true });
const popover = useTemplateRef("popover");
let armTicket = 0;

function close(): void {
  if (!open.value) return;
  open.value = false;
  emit("closed");
}

function onWindowClick(event: MouseEvent): void {
  const target = event.target;
  if (!open.value || (target instanceof Node && popover.value?.contains(target))) return;
  // Let a toggle control finish its own click first. Closing synchronously here
  // would make the toggle see the popover as closed and immediately reopen it.
  const ticket = armTicket;
  window.setTimeout(() => {
    if (ticket === armTicket && open.value) close();
  }, 0);
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  event.preventDefault();
  event.stopPropagation();
  close();
}

function removeListeners(): void {
  window.removeEventListener("click", onWindowClick, true);
  window.removeEventListener("keydown", onWindowKeydown, true);
}

watch(
  open,
  (value) => {
    armTicket++;
    removeListeners();
    if (!value) return;
    window.addEventListener("click", onWindowClick, true);
    window.addEventListener("keydown", onWindowKeydown, true);
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  armTicket++;
  removeListeners();
});
</script>

<template>
  <div v-if="open" ref="popover" class="ui-popover">
    <slot />
  </div>
</template>

<style scoped>
.ui-popover {
  position: absolute;
  top: calc(100% + var(--space-2));
  left: 0;
  z-index: var(--z-popover);
  box-sizing: border-box;
  max-width: calc(100vw - var(--space-5));
  max-height: calc(100dvh - var(--space-5));
  overflow: auto;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-2);
  box-shadow: var(--shadow-pop);
  font: var(--text-md) / var(--leading) var(--font-sans);
}
</style>
