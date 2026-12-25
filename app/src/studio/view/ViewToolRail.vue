<script setup lang="ts">
import UiIconButton from "../../ui/UiIconButton.vue";
import type { IconName } from "../../ui/icons.ts";
import { EGA_COLOUR_NAMES } from "../../../../src/studio/itemGroups.ts";
import type { ViewTool } from "./useViewTools.ts";

/**
 * The tool rail on the canvas's left edge: the drawing tools, the eraser and
 * the recolour, the paint colour, the selection, the pipette and the flip;
 * each tooltip is its name and key ("Line · L").
 */
const { frozen, color } = defineProps<{
  /** Drawing is blocked: the tools that change pixels are disabled. */
  frozen: boolean;
  /** The paint colour. */
  color: number;
}>();
const emit = defineEmits<{ flip: [] }>();
const tool = defineModel<ViewTool>("tool", { required: true });
interface RailTool {
  readonly id: ViewTool;
  readonly icon: IconName;
  readonly label: string;
  readonly key: string;
  readonly draws?: boolean;
}
const DRAW: readonly RailTool[] = [
  { id: "pencil", icon: "pencil", label: "Pencil", key: "B", draws: true },
  { id: "eraser", icon: "eraser", label: "Eraser", key: "E", draws: true },
  { id: "fill", icon: "fill", label: "Fill", key: "G", draws: true },
  { id: "line", icon: "line", label: "Line", key: "L", draws: true },
  { id: "rect", icon: "rect", label: "Rectangle", key: "R", draws: true },
  { id: "recolor", icon: "palette", label: "Recolour", key: "C", draws: true },
];
const PICK: readonly RailTool[] = [
  { id: "select", icon: "marquee", label: "Select", key: "M" },
  { id: "pipette", icon: "pipette", label: "Pipette", key: "I" },
];
/** Why the drawing tools are off, on their tooltips. */
const PAUSED = "Drawing pauses while the actor is read-only or an AI change is open";
</script>

<template>
  <aside class="view-rail" role="toolbar" aria-orientation="vertical" aria-label="Tools">
    <UiIconButton
      v-for="entry in DRAW"
      :key="entry.id"
      :icon="entry.icon"
      :label="entry.label"
      :shortcut="entry.key"
      :pressed="tool === entry.id"
      :disabled="entry.draws && frozen"
      :title="entry.draws && frozen ? PAUSED : `${entry.label} · ${entry.key}`"
      :data-tool="entry.id"
      @click="tool = entry.id"
    />
    <span
      class="view-rail__colour"
      :style="{ background: `var(--agi-${color})` }"
      role="img"
      :aria-label="`Colour ${color}, ${EGA_COLOUR_NAMES[color]}`"
      :title="`Colour ${color}, ${EGA_COLOUR_NAMES[color]}`"
    ></span>
    <span class="view-rail__sep" aria-hidden="true"></span>
    <UiIconButton
      v-for="entry in PICK"
      :key="entry.id"
      :icon="entry.icon"
      :label="entry.label"
      :shortcut="entry.key"
      :pressed="tool === entry.id"
      :title="`${entry.label} · ${entry.key}`"
      :data-tool="entry.id"
      @click="tool = entry.id"
    />
    <UiIconButton
      icon="flip"
      label="Flip"
      shortcut="H"
      :disabled="frozen"
      :title="frozen ? PAUSED : 'Flip · H (selection, else the cel)'"
      data-tool="flip"
      @click="emit('flip')"
    />
  </aside>
</template>

<style scoped>
.view-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-0);
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: thin;
  padding: var(--space-2) 0;
  border-right: 1px solid var(--hairline);
  background: var(--surface-1);
}
.view-rail__colour {
  width: var(--space-6);
  height: var(--space-4);
  margin: var(--space-2) 0;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
}
.view-rail__sep {
  width: var(--space-6);
  height: 1px;
  margin: var(--space-1) 0;
  background: var(--hairline);
}
/* On a phone the tools stand in one row under the cel, above the colours. */
@media (max-width: 600px) {
  .view-rail {
    flex-direction: row;
    gap: 0;
    padding: 0;
    border-right: 0;
    border-bottom: 1px solid var(--hairline);
  }
  .view-rail :deep(.ui-icon-btn) {
    flex: 1;
    height: var(--control-h-touch);
  }
  .view-rail__colour,
  .view-rail__sep {
    display: none;
  }
}
/* A short window (1280×720) keeps every tool in view with the small buttons. */
@media (min-width: 601px) and (max-height: 800px) {
  .view-rail :deep(.ui-icon-btn) {
    width: var(--control-h-sm);
    height: var(--control-h-sm);
  }
  .view-rail__colour {
    margin: var(--space-1) 0;
  }
}
</style>
