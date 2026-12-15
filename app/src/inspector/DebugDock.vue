<script setup lang="ts">
/**
 * The AGI inspector's floating frame in Play mode (Create hosts the same
 * controls in its Inspect tab). Placement follows the usual inspector
 * pattern: docked just outside the frame's right edge by default so it
 * never covers the game; grab the header to float it anywhere over the
 * stage; the − button collapses it to a title strip. The controls and their
 * state live in inspector/; the marks over the stage are InspectorOverlay.
 */
import { onBeforeUnmount, ref, useId, useTemplateRef } from "vue";
import InspectorView from "./InspectorView.vue";
import { useInspector, type InspectorTab } from "./useInspector.ts";
import UiIconButton from "../ui/UiIconButton.vue";
import UiSheet from "../ui/UiSheet.vue";
import UiTabs from "../ui/UiTabs.vue";

const emit = defineEmits<{ close: [] }>();

const { tab } = useInspector();
const collapsed = ref(false);
const sheetOpen = ref(true);
const dockEl = useTemplateRef("dock");
const tabIdPrefix = useId();
const TABS: readonly {
  value: InspectorTab;
  label: InspectorTab;
  id: string;
  controls: string;
  testid: string;
}[] = [
  {
    value: "screen",
    label: "screen",
    id: `${tabIdPrefix}-tab-screen`,
    controls: `${tabIdPrefix}-panel-screen`,
    testid: "dbg-tab-screen",
  },
  {
    value: "state",
    label: "state",
    id: `${tabIdPrefix}-tab-state`,
    controls: `${tabIdPrefix}-panel-state`,
    testid: "dbg-tab-state",
  },
  {
    value: "timeline",
    label: "timeline",
    id: `${tabIdPrefix}-tab-timeline`,
    controls: `${tabIdPrefix}-panel-timeline`,
    testid: "dbg-tab-timeline",
  },
];

// ---------- placement: docked / floating drag / collapsed ----------

const floating = ref(false);
const floatPos = ref({ x: 8, y: 8 });
let drag: { x: number; y: number; px: number; py: number; ox: number; oy: number } | null = null;
let moveFrame = 0;

function dockElement(): HTMLElement | null {
  const exposed = dockEl.value as { element?: HTMLElement | null } | null;
  return exposed?.element ?? null;
}

/** Closing returns to the visible inspector entry, or to the game in full screen. */
function inspectorFocusTarget(): HTMLElement | null {
  for (const selector of ['[data-testid="settings-menu"]', '[data-testid="input-line"]']) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element?.isConnected && element.getClientRects().length > 0) return element;
  }
  return null;
}

function onHeadPointerDown(ev: PointerEvent): void {
  if ((ev.target as HTMLElement).closest("button")) return;
  const dock = dockElement();
  const host = dock?.offsetParent;
  if (!dock || !(host instanceof HTMLElement)) return;
  const hostRect = host.getBoundingClientRect();
  const dockRect = dock.getBoundingClientRect();
  floating.value = true;
  floatPos.value = {
    x: dockRect.left - hostRect.left,
    y: dockRect.top - hostRect.top,
  };
  drag = {
    x: ev.clientX,
    y: ev.clientY,
    px: ev.clientX,
    py: ev.clientY,
    ox: floatPos.value.x,
    oy: floatPos.value.y,
  };
  (ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId);
}

function applyDrag(): void {
  if (!drag) return;
  const dock = dockElement();
  const host = dock?.offsetParent;
  const w = dock?.offsetWidth ?? 320;
  const h = host instanceof HTMLElement ? host.offsetHeight : 400;
  const hw = host instanceof HTMLElement ? host.offsetWidth : 640;
  floatPos.value = {
    x: Math.min(Math.max(drag.ox + drag.x - drag.px, -w + 48), hw - 48),
    y: Math.min(Math.max(drag.oy + drag.y - drag.py, 0), h - 36),
  };
}

function onHeadPointerMove(ev: PointerEvent): void {
  if (!drag) return;
  drag.x = ev.clientX;
  drag.y = ev.clientY;
  if (moveFrame !== 0) return;
  moveFrame = requestAnimationFrame(() => {
    moveFrame = 0;
    applyDrag();
  });
}

function onHeadPointerUp(): void {
  if (moveFrame !== 0) cancelAnimationFrame(moveFrame);
  moveFrame = 0;
  applyDrag();
  drag = null;
}

onBeforeUnmount(() => {
  if (moveFrame !== 0) cancelAnimationFrame(moveFrame);
});
</script>

<template>
  <UiSheet
    ref="dock"
    v-model:open="sheetOpen"
    title="Game inspector"
    edge="right"
    density="compact"
    flush
    class="debug-dock"
    :class="{ floating, collapsed }"
    :style="floating ? { '--fx': `${floatPos.x}px`, '--fy': `${floatPos.y}px` } : {}"
    header-title="Drag to float · − collapses · ⇥ re-docks"
    header-testid="dbg-head"
    data-testid="debug-dock"
    :restore-focus="inspectorFocusTarget"
    @closed="emit('close')"
    @header-pointerdown="onHeadPointerDown"
    @header-pointermove="onHeadPointerMove"
    @header-pointerup="onHeadPointerUp"
    @header-pointercancel="onHeadPointerUp"
    @click.stop
    @pointerdown.stop
  >
    <template #heading>
      <span class="dd-grip">⠿</span>
      <span class="dd-title">Inspector</span>
    </template>
    <template #actions>
      <UiIconButton
        v-if="floating"
        icon="panel-right"
        label="Dock beside the frame"
        size="sm"
        data-testid="dbg-dock-back"
        @click="floating = false"
      />
      <UiIconButton
        :icon="collapsed ? 'plus' : 'minus'"
        :label="collapsed ? 'Expand' : 'Collapse'"
        size="sm"
        data-testid="dbg-collapse"
        @click="collapsed = !collapsed"
      />
    </template>
    <div v-if="!collapsed" class="dd-tabbar">
      <UiTabs v-model="tab" label="Inspector sections" size="sm" block :tabs="TABS" />
    </div>
    <InspectorView v-if="!collapsed" :panel-id-prefix="tabIdPrefix" />
  </UiSheet>
</template>

<style scoped>
.debug-dock {
  width: 320px;
  color: var(--ink-2);
}

/* Docked: parked just outside the frame's right edge, never covering play. */
.debug-dock:not(.floating) {
  top: 0;
  bottom: 0;
  left: calc(100% + 12px);
  right: auto;
}

/* Floating: user-dragged over the stage, clamped inside the frame. */
.debug-dock.floating {
  top: 0;
  right: auto;
  bottom: auto;
  left: 0;
  max-height: calc(100% - 12px);
  transform: translate(var(--fx, 8px), var(--fy, 8px));
}

/* Narrow/portrait screens: the docked position would overflow the viewport,
   so it starts as an in-frame floating panel instead. */
@media (max-width: 1340px), (orientation: portrait) {
  .debug-dock:not(.floating) {
    top: var(--space-3);
    right: var(--space-3);
    bottom: var(--space-3);
    left: auto;
    width: min(320px, 62%);
  }
}

.debug-dock.collapsed {
  bottom: auto;
  height: auto;
}

.debug-dock :deep(.ui-sheet__head) {
  cursor: grab;
  touch-action: none;
  user-select: none;
}
.debug-dock :deep(.ui-sheet__head:active) {
  cursor: grabbing;
}
.debug-dock.collapsed :deep(.ui-sheet__head) {
  border-bottom-color: transparent;
}
.dd-grip {
  color: var(--ink-3);
  font-size: var(--text-2xs);
}
.dd-title {
  color: var(--action);
  font-size: var(--text-xs);
  font-weight: var(--weight-bold);
  letter-spacing: 0.04em;
}
.dd-tabbar {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--hairline);
  background: var(--surface-2);
}
</style>
