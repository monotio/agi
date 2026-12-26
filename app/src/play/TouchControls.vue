<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { AGI_KEY, translatePlatformKey } from "../../../src/runtime/keys.ts";
import { DEFAULT_V2_PROFILE, profileById } from "../../../src/runtime/profile.ts";
import { FUNCTION_KEYS } from "./gameControls.ts";
import UiIcon from "../ui/UiIcon.vue";
import UiSelect from "../ui/UiSelect.vue";

const {
  disabled,
  keyboardDisabled,
  navigating,
  typing,
  hold,
  profile,
  menu,
  keyLabels = {},
} = defineProps<{
  disabled: boolean;
  keyboardDisabled: boolean;
  navigating: boolean;
  /** The game's open prompt takes text or a number. */
  typing: boolean;
  hold: boolean;
  profile: string | null;
  /** The game's Amiga menu strip can open now: offer it, since touch has no right button. */
  menu: boolean;
  /** What this game does with a key, by AGI key word (gameControls.ts touchKeyLabels). */
  keyLabels?: Record<number, string>;
}>();
const emit = defineEmits<{
  direction: [direction: number];
  key: [code: number];
  keyboard: [];
  menu: [];
}>();
const active = ref<number>();
const assistiveHeld = ref(false);
let pointer: number | null = null;
let heldKey: string | null = null;
const build = computed(() => profileById(profile) ?? DEFAULT_V2_PROFILE);
const directions = [
  { dir: 8, angle: -135, name: "northwest" },
  { dir: 1, angle: -90, name: "north" },
  { dir: 2, angle: -45, name: "northeast" },
  { dir: 7, angle: 180, name: "west" },
  { dir: 0, angle: 0, name: "Keyboard" },
  { dir: 3, angle: 0, name: "east" },
  { dir: 6, angle: 135, name: "southwest" },
  { dir: 5, angle: 90, name: "south" },
  { dir: 4, angle: 45, name: "southeast" },
];
/**
 * The joystick button words each machine can make (F-IN-17): two PC buttons
 * with their double presses, one Amiga button whose double press (or a right
 * double-click) makes 0x0401, and none on the IIgs, whose buttons press Enter.
 */
const fireKeys = computed<Record<string, number>>(() =>
  build.value.presentation === "iigs"
    ? {}
    : build.value.presentation === "amiga"
      ? { Fire: 0x0101, "Fire twice": 0x0401 }
      : { "Fire 1": 0x0101, "Fire 2": 0x0201, "Fire 1 twice": 0x0301, "Fire 2 twice": 0x0401 },
);
const extraKeys = computed<Record<string, number>>(() => ({
  ...FUNCTION_KEYS,
  Tab: AGI_KEY.TAB,
  Backspace: AGI_KEY.BACKSPACE,
  Insert: AGI_KEY.INSERT,
  Delete: translatePlatformKey({ key: "Delete" }, profile) ?? AGI_KEY.DELETE,
  "Scroll Lock": 0x4600,
  ...(build.value.keypadStop ? { Stop: 0xf500 } : {}),
  ...fireKeys.value,
  ...(build.value.presentation !== "pc" ? { Sound: 0xff00 } : {}),
}));
const modifier = ref<"none" | "ctrl" | "alt">("none");
const letters = "abcdefghijklmnopqrstuvwxyz".split("");

function press(event: PointerEvent, dir: number): void {
  if (disabled || event.button !== 0 || pointer !== null || heldKey !== null) return;
  if (assistiveHeld.value) release();
  pointer = event.pointerId;
  active.value = dir;
  const target = event.currentTarget as HTMLElement;
  // Synthetic accessibility/test events need not represent an active pointer.
  try {
    target.setPointerCapture(event.pointerId);
  } catch {
    /* No active pointer. */
  }
  emit("direction", dir);
}

function pressKey(event: KeyboardEvent, dir: number): void {
  if (event.key !== "Enter" && event.key !== " ") return;
  // Cancel native button activation: this key's down/up already owns the gesture.
  event.preventDefault();
  if (disabled || event.repeat || pointer !== null || heldKey !== null) return;
  if (assistiveHeld.value) release();
  heldKey = event.key;
  active.value = dir;
  emit("direction", dir);
}

function release(event?: Event): void {
  if (pointer === null && heldKey === null && !assistiveHeld.value) return;
  if (event instanceof PointerEvent && event.pointerId !== pointer) return;
  if (event instanceof KeyboardEvent && event.key !== heldKey) return;
  pointer = null;
  heldKey = null;
  assistiveHeld.value = false;
  active.value = undefined;
  emit("direction", 0);
}

/** Click-only activation holds a virtual key until another activation or blur. */
function clickDirection(event: MouseEvent, dir: number): void {
  if (disabled || event.detail !== 0 || pointer !== null || heldKey !== null) return;
  if (assistiveHeld.value) {
    const stopping = active.value === dir && !navigating;
    release();
    if (stopping) return;
  }
  if (hold && !navigating) {
    assistiveHeld.value = true;
    active.value = dir;
    emit("direction", dir);
    return;
  }
  emit("direction", dir);
  emit("direction", 0);
}

function hidden(): void {
  if (document.hidden) release();
}

watch(
  () => disabled,
  (disabled) => {
    if (disabled) release();
  },
);
onMounted(() => {
  window.addEventListener("blur", release);
  document.addEventListener("visibilitychange", hidden);
});
onBeforeUnmount(() => {
  release();
  window.removeEventListener("blur", release);
  document.removeEventListener("visibilitychange", hidden);
});
</script>

<template>
  <section class="touch-controls" data-testid="touch-controls" aria-label="Touch game controls">
    <div class="touch-main">
      <div class="direction-pad" role="group" :aria-label="navigating ? 'Navigate dialog' : 'Walk'">
        <button
          v-for="direction in directions"
          :key="direction.dir"
          type="button"
          :disabled="disabled || (direction.dir === 0 && keyboardDisabled)"
          :class="{ pressed: active === direction.dir, 'keyboard-key': direction.dir === 0 }"
          :aria-pressed="
            hold && !navigating && direction.dir ? active === direction.dir : undefined
          "
          :aria-label="
            direction.dir
              ? `${navigating ? 'Navigate' : 'Walk'} ${direction.name}`
              : 'Type on the keyboard'
          "
          @pointerdown.prevent="direction.dir ? press($event, direction.dir) : undefined"
          @pointerup="release"
          @pointercancel="release"
          @lostpointercapture="release"
          @keydown="direction.dir ? pressKey($event, direction.dir) : undefined"
          @keyup="release"
          @blur="release"
          @click="direction.dir ? clickDirection($event, direction.dir) : emit('keyboard')"
        >
          <UiIcon
            v-if="direction.dir"
            name="arrow-right"
            :size="22"
            :style="{ transform: `rotate(${direction.angle}deg)` }"
          />
          <template v-else>Type</template>
        </button>
      </div>
      <div class="action-keys">
        <button type="button" :disabled @click="emit('key', AGI_KEY.ENTER)">Enter</button>
        <button
          type="button"
          :disabled
          :aria-label="keyLabels[AGI_KEY.ESCAPE] ? 'Esc' : undefined"
          :aria-describedby="keyLabels[AGI_KEY.ESCAPE] ? 'key-caption-esc' : undefined"
          @click="emit('key', AGI_KEY.ESCAPE)"
        >
          Esc<small v-if="keyLabels[AGI_KEY.ESCAPE]" id="key-caption-esc" class="key-caption">{{
            keyLabels[AGI_KEY.ESCAPE]
          }}</small>
        </button>
        <button type="button" :disabled @click="emit('key', AGI_KEY.SPACE)">Space</button>
        <button v-if="menu" type="button" :disabled data-testid="touch-menu" @click="emit('menu')">
          Menu
        </button>
      </div>
    </div>
    <p class="movement-help">
      {{
        typing
          ? "Tap Type to write · Enter accepts · Esc returns"
          : navigating
            ? "Arrows select · Enter accepts · Esc returns"
            : assistiveHeld
              ? "Activate this arrow again to stop."
              : hold
                ? "Hold an arrow to walk. Release to stop."
                : "Tap an arrow to walk. Tap it again to stop."
      }}
    </p>
    <details class="extra-keys">
      <summary><UiIcon name="keyboard" :size="16" />Keys</summary>
      <div class="key-grid">
        <button
          v-for="(code, label) in extraKeys"
          :key="label"
          type="button"
          :disabled
          :aria-label="keyLabels[code] ? label : undefined"
          :aria-describedby="keyLabels[code] ? `key-caption-${code}` : undefined"
          @click="emit('key', code)"
        >
          {{ label
          }}<small v-if="keyLabels[code]" :id="`key-caption-${code}`" class="key-caption">{{
            keyLabels[code]
          }}</small>
        </button>
      </div>
      <label class="modifier"
        >Letter keys
        <UiSelect v-model="modifier" :disabled aria-label="Key modifier">
          <option value="none">Letters</option>
          <option value="ctrl">Ctrl + letter</option>
          <option value="alt">Alt + letter</option>
        </UiSelect>
      </label>
      <div class="key-grid letters">
        <button
          v-for="letter in letters"
          :key="letter"
          type="button"
          :disabled
          @click="
            emit(
              'key',
              translatePlatformKey(
                {
                  key: letter,
                  ctrlKey: modifier === 'ctrl',
                  altKey: modifier === 'alt',
                },
                profile,
              ) ?? letter.charCodeAt(0),
            )
          "
        >
          {{
            modifier === "none"
              ? letter
              : `${modifier === "ctrl" ? "Ctrl" : "Alt"}+${letter.toUpperCase()}`
          }}
        </button>
      </div>
    </details>
  </section>
</template>

<style scoped>
.touch-controls {
  width: min(100%, 360px);
  color: var(--ink-2);
}
.touch-main {
  display: flex;
  gap: var(--space-5);
  justify-content: center;
}
.direction-pad {
  display: grid;
  grid-template-columns: repeat(3, 48px);
  gap: var(--space-1);
}
button,
summary {
  font: inherit;
  color: inherit;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  background: var(--surface-2);
}
button {
  min-width: var(--control-h-touch);
  min-height: var(--control-h-touch);
  padding: var(--space-2);
  cursor: pointer;
  touch-action: manipulation;
}
.direction-pad button {
  display: grid;
  place-items: center;
  font-size: var(--text-xl);
  touch-action: none;
  user-select: none;
  -webkit-touch-callout: none;
}
.direction-pad :deep(.ui-icon) {
  pointer-events: none;
}
.direction-pad .keyboard-key {
  font-size: var(--text-sm);
  font-weight: 600;
}
button:active,
button.pressed {
  background: var(--action-soft);
  border-color: var(--action);
}
button:disabled {
  opacity: 0.4;
  cursor: default;
}
.action-keys {
  display: grid;
  gap: var(--space-1);
  min-width: 88px;
}
.movement-help {
  font-size: var(--text-xs);
  margin: var(--space-3) 0;
  text-align: center;
}
/* More keys: a compact control, centred under the pad, not a full-width bar. */
.extra-keys {
  display: flex;
  flex-direction: column;
  align-items: center;
}
summary {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--control-h-touch);
  box-sizing: border-box;
  padding: 0 var(--space-5);
  font-weight: var(--weight-semibold);
  cursor: pointer;
  list-style: none;
}
summary::-webkit-details-marker {
  display: none;
}
.extra-keys[open] summary {
  border-color: var(--action-line);
  color: var(--action);
}
.extra-keys[open] > :not(summary) {
  align-self: stretch;
}
.key-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: var(--space-1);
  margin: var(--space-3) 0;
}
/* The game's own name for a key, under the key's name. */
.key-caption {
  display: block;
  font-size: var(--text-2xs);
  line-height: 1.15;
  color: var(--ink-3);
  overflow-wrap: anywhere;
}
.modifier {
  display: flex;
  gap: var(--space-3);
  align-items: center;
  margin-top: var(--space-4);
}
.extra-keys[open] {
  max-height: 45vh;
  overflow: auto;
}
/* The stable layout's orientation (App.vue), which a keyboard cannot flip.
   A plain ancestor selector: scoped CSS scopes only the last compound, and a
   `:global(.x) .y` would compile to the bare `.x`, styling the app container. */
.layout-landscape-short .direction-pad {
  grid-template-columns: repeat(3, var(--control-h-touch));
  gap: var(--space-0);
}
.layout-landscape-short .touch-main {
  gap: var(--space-3);
}
.layout-landscape-short .action-keys {
  min-width: 64px;
  gap: var(--space-0);
}
.layout-landscape-short .touch-controls {
  width: 220px;
}
.layout-landscape-short .movement-help {
  font-size: var(--text-2xs);
}
</style>
