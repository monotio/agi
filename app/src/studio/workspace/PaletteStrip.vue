<script setup lang="ts">
import { computed } from "vue";
import type { PicturePlane } from "../../../../src/studio/pictureQuery.ts";
import { paletteCss, useGamePalette } from "../../render/useGamePalette.ts";
import { EGA_COLOUR_NAMES } from "../../../../src/studio/itemGroups.ts";
import { CONTROL_VALUES, priorityMeaning } from "../studioView.ts";

type Choice = number | null | "band";
const {
  plane = "visual",
  value,
  full = false,
  band = undefined,
  disabled = false,
} = defineProps<{
  plane?: PicturePlane;
  value: Choice | undefined;
  /** PICTURE's row: Off comes last, and a narrow editor shows the choices in two rows. */
  full?: boolean;
  /** The band under the cursor, when new shapes may match it. */
  band?: number | undefined;
  disabled?: boolean;
}>();
const emit = defineEmits<{ choose: [value: Choice] }>();
const palette = useGamePalette();
interface Option {
  readonly value: Choice;
  readonly label: string;
  readonly text: string;
  readonly colour?: number;
}
/**
 * Visual offers the 16 colours. Priority offers the band by height, the
 * four control lines (wall, gate, trigger, water), then the priority bands
 * 4–15, each marked with the colour the canvas paints it in.
 */
const options = computed<Option[]>(() => {
  const off: Option[] = full
    ? [{ value: null, label: `Off: draw no ${plane === "visual" ? "colour" : plane}`, text: "Off" }]
    : [];
  if (plane === "visual")
    return [
      ...Array.from({ length: 16 }, (_, value) => ({
        value,
        colour: value,
        label: `Colour ${value}: ${EGA_COLOUR_NAMES[value]}`,
        text: "",
      })),
      ...off,
    ];
  return [
    ...(band === undefined
      ? []
      : [
          {
            value: "band",
            label: `By height: priority follows how low it stands. Now ${band}`,
            text: "By height",
          } as const,
        ]),
    ...CONTROL_VALUES.map((control) => ({
      value: control.value,
      colour: control.colour,
      label: `${control.name}: ${control.help}`,
      text: String(control.value),
    })),
    ...Array.from({ length: 12 }, (_, k) => ({
      value: k + 4,
      colour: k + 4,
      label: `Priority ${k + 4}: ${priorityMeaning(k + 4)}`,
      text: String(k + 4),
    })),
    ...off,
  ];
});
const mark = (option: Option) =>
  option.colour === undefined
    ? undefined
    : plane === "visual"
      ? { background: paletteCss(palette.value, option.colour) }
      : { "--mark": `var(--agi-${option.colour})` };
const STEPS: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
/** Left and Right step through the choices; Up and Down too, or cross to the other row. */
function key(event: KeyboardEvent, index: number): void {
  const step = STEPS[event.key];
  if (!step || disabled) return;
  event.preventDefault();
  const cells = [...(event.currentTarget as HTMLElement).parentElement!.querySelectorAll("button")];
  let next = (index + step + cells.length) % cells.length;
  if (event.key === "ArrowUp" || event.key === "ArrowDown") {
    const from = cells[index]!.getBoundingClientRect();
    let nearest = Infinity;
    cells.forEach((cell, other) => {
      const { left, top } = cell.getBoundingClientRect();
      const away = Math.abs(left - from.left);
      if (top === from.top || away >= nearest) return;
      nearest = away;
      next = other;
    });
  }
  emit("choose", options.value[next]!.value);
  cells[next]!.focus();
}
</script>
<template>
  <div class="workspace-palette" :class="{ 'is-full': full, 'has-band': band !== undefined }">
    <div
      class="workspace-palette__choices"
      :class="`is-${plane}`"
      role="radiogroup"
      :aria-label="plane === 'visual' ? 'Palette' : 'Priority'"
    >
      <button
        v-for="(option, index) in options"
        :key="String(option.value)"
        type="button"
        role="radio"
        :aria-checked="value === option.value"
        :tabindex="
          value === option.value ||
          (!options.some((option) => option.value === value) && index === 0)
            ? 0
            : -1
        "
        :aria-label="option.label"
        :title="option.label"
        :disabled
        :data-colour="option.value ?? 'off'"
        :class="{ 'is-word': option.colour === undefined }"
        :style="mark(option)"
        @click="emit('choose', option.value)"
        @keydown="key($event, index)"
      >
        {{ option.text }}
      </button>
    </div>
  </div>
</template>
<style scoped>
.workspace-palette {
  display: flex;
  justify-content: center;
  align-items: center;
  box-sizing: border-box;
  min-width: 0;
  padding: var(--space-3);
}
.workspace-palette__choices {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: var(--space-2);
}
.workspace-palette.is-full {
  flex: 1;
  padding: 0;
}
.is-full .workspace-palette__choices {
  display: grid;
  flex: 1;
  grid-auto-flow: column;
  grid-auto-columns: minmax(22px, 32px);
  justify-content: start;
  gap: var(--space-1);
}
button {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
  background: var(--surface-3);
  color: var(--ink);
  font: var(--text-xs) var(--font-mono);
  cursor: pointer;
}
.is-full button {
  width: auto;
  min-width: 0;
}
button.is-word {
  color: var(--ink-2);
  font: var(--text-2xs) var(--font-sans);
  white-space: nowrap;
}
.has-band .workspace-palette__choices {
  grid-template-columns: 60px;
}
/* Priority values keep their number readable over a strip of the canvas colour. */
.is-priority button:not(.is-word) {
  box-shadow: inset 0 -4px 0 0 var(--mark);
}
button[aria-checked="true"] {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}
button:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
/* Eight values to a row, then Off. "By height" and Off are two cells wide, one on each row. */
@container palette-row (max-width: 800px) {
  .is-full .workspace-palette__choices {
    grid-auto-flow: row;
    grid-template-columns: repeat(9, minmax(0, 40px));
    gap: var(--space-2) var(--space-1);
  }
  .is-full button:last-child {
    grid-column: 9;
  }
  .is-full:not(.has-band) button:last-child {
    grid-row: 1 / 3;
    height: auto;
    align-self: stretch;
  }
  .has-band .workspace-palette__choices {
    grid-template-columns: repeat(10, minmax(0, 36px));
  }
  .has-band button:first-child {
    grid-column: span 2;
  }
  .has-band button:last-child {
    grid-column: 9 / 11;
  }
}
@media (max-width: 600px), (max-width: 959px) and (max-height: 440px) {
  .is-full {
    align-self: start;
  }
  .is-full button {
    height: var(--control-h-touch);
  }
}
</style>
