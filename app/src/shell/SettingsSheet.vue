<script setup lang="ts">
/**
 * The one settings sheet: sound and display, AI, this game's downloads and
 * Start over, and the advanced diagnostics. A modal sheet anchored to the
 * right edge, with no background — the game stays visible. Tab and Shift+Tab
 * cycle inside it and never reach the page behind; Escape closes it from
 * anywhere and returns focus to the Settings button; a click outside closes
 * it too, leaving focus with what was clicked. Toggles keep it open; actions
 * close it. Keys pressed inside never reach the game (App.vue skips events
 * from dialogs).
 */
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onBeforeUnmount,
  ref,
  useId,
  useTemplateRef,
} from "vue";
import GameDownloadDialog from "../home/GameDownloadDialog.vue";
import type { DownloadKind } from "../library/downloadName.ts";
import { useLogicFormatSettings } from "../settings/logicFormat.ts";
import { useAmigaRegion } from "../settings/amigaRegion.ts";
import { usePcDisplay } from "../settings/pcDisplay.ts";
import { useArrowDiagonals } from "../settings/arrowDiagonals.ts";
import { pcDisplaysFor } from "../../../src/runtime/display.ts";
import { PROFILES, type ProfileId } from "../../../src/runtime/profile.ts";
import { CRT_STEPS } from "../settings/crtPreference.ts";
import UiIcon from "../ui/UiIcon.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import UiSelect from "../ui/UiSelect.vue";
import UiSwitch from "../ui/UiSwitch.vue";
import { useClickWalk } from "../settings/clickWalk.ts";
import type { UnbuiltRoomExit } from "../../../src/agent/roomFlow.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShell } from "./useShell.ts";
import { useShellBridge } from "./shellBridge.ts";
import { nextAudioMode, soundChipLabel, soundFamily } from "../audio/useAudioController.ts";

const { touchControls, crtAmount, originalAspect, gpuBackend, debugOpen, exportBusy } =
  defineProps<{
    touchControls: boolean;
    crtAmount: number;
    originalAspect: boolean;
    gpuBackend: string | undefined;
    debugOpen: boolean;
    exportBusy: boolean;
  }>();

const emit = defineEmits<{
  "update:touchControls": [value: boolean];
  "update:crtAmount": [value: number];
  "update:originalAspect": [value: boolean];
  "update:debugOpen": [value: boolean];
  "export-zip": [kind: DownloadKind];
  "start-over": [];
  /** Open Developer activity, which no screen keeps on the page. */
  "developer-activity": [];
}>();

const SaveFilesDialog = defineAsyncComponent(() => import("../saves/SaveFilesDialog.vue"));

const { state, resumeAudio, toggleMute, setAudioMode, currentGame, inspectUnbuiltExits } =
  useEngineApi();

function onSoundToggle(): void {
  if (!toggleMute()) void resumeAudio();
}
const { aiModelLabel, aiSettingsUnavailable, openAiSettings } = useAiSettings();
const shell = useShell();
const bridge = useShellBridge();
const { formatOnLeaving, setFormatOnLeaving } = useLogicFormatSettings();

const sheet = useTemplateRef("sheet");
const crtId = useId();
const amigaRegionId = useId();
const { region: amigaRegion, setRegion: setAmigaRegion } = useAmigaRegion();
const pcDisplayId = useId();
const { enabled: arrowDiagonals, setEnabled: setArrowDiagonals } = useArrowDiagonals();
const { display: pcDisplay, setDisplay: setPcDisplay } = usePcDisplay();
/** The displays the running game's build verifies; the choice shows when there are two. */
const pcDisplays = computed(() =>
  state.profile !== null && Object.hasOwn(PROFILES, state.profile)
    ? pcDisplaysFor(PROFILES[state.profile as ProfileId])
    : [],
);
const { enabled: clickWalk, setEnabled: setClickWalk } = useClickWalk();
const open = ref(false);
/** Advanced disclosure: machine, control and diagnostic settings live under it. */
const advanced = ref(false);
let trigger: HTMLElement | null = null;

function onOutsidePointerDown(event: PointerEvent): void {
  const target = event.target;
  if (!(target instanceof Node)) return;
  if (sheet.value?.contains(target) || trigger?.contains(target)) return;
  // A click into another dialog (AI settings) is not a click outside.
  if (target instanceof Element && target.closest("dialog[open]")) return;
  close("stay");
}

const TAB_STOPS =
  "button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

/**
 * Tab past either end of the sheet wraps to its other end; from anywhere
 * outside it (focus dropped to the page body), Tab enters it.
 */
function trapTab(event: KeyboardEvent): void {
  const root = sheet.value;
  if (!root) return;
  const stops = Array.from(root.querySelectorAll<HTMLElement>(TAB_STOPS)).filter(
    (stop) => stop.getClientRects().length > 0,
  );
  const first = stops[0];
  const last = stops.at(-1);
  if (!first || !last) return;
  const active = document.activeElement;
  const inside = active instanceof Node && root.contains(active);
  const edge = event.shiftKey ? first : last;
  if (inside && active !== edge) return;
  event.preventDefault();
  (event.shiftKey ? last : first).focus({ preventScroll: true });
}

/**
 * Keys while the sheet is open: Escape anywhere closes it (the sheet, not the
 * game, takes it) and Tab stays inside it.
 */
function onWindowKeydown(event: KeyboardEvent): void {
  if ((event.key !== "Escape" && event.key !== "Tab") || event.defaultPrevented) return;
  // Another dialog above the sheet (AI settings) handles its own keys.
  const target = event.target;
  const other = target instanceof Element ? target.closest("dialog[open]") : null;
  if (other && other !== sheet.value) return;
  if (event.key === "Tab") {
    trapTab(event);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  close("trigger");
}

/**
 * Keep the sheet's keyboard focus through delayed background focus requests.
 * Outside pointer clicks, Escape and actions close it through their own handlers.
 */
function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;
  if (!(next instanceof Node)) return;
  if (sheet.value?.contains(next) || trigger?.contains(next)) return;
  const previous = event.target;
  void nextTick(() => {
    if (open.value && previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  });
}

async function show(from: HTMLElement | null): Promise<void> {
  trigger = from;
  open.value = true;
  window.addEventListener("pointerdown", onOutsidePointerDown, true);
  window.addEventListener("keydown", onWindowKeydown, true);
  await nextTick();
  if (!sheet.value?.open) sheet.value?.show();
  sheet.value?.querySelector<HTMLElement>("[data-sheet-item]")?.focus({ preventScroll: true });
}

/**
 * Close the sheet. "game" hands the keyboard back to the running game (the
 * trigger at the menu screen); "trigger" returns it to the gear; "stay"
 * leaves focus where the closing click put it.
 */
function close(focus: "game" | "trigger" | "stay"): void {
  if (!open.value) return;
  open.value = false;
  window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  window.removeEventListener("keydown", onWindowKeydown, true);
  sheet.value?.close();
  if (focus === "game" && state.phase === "running") bridge.focusGameInput();
  else if (focus !== "stay") trigger?.focus({ preventScroll: true });
}

function toggle(from: HTMLElement | null): void {
  if (open.value) close("trigger");
  else void show(from);
}

/** Actions leave the sheet; the flows they start own focus from here. */
function act(run: () => void): void {
  close("stay");
  run();
}

function onInspectorToggle(next: boolean): void {
  emit("update:debugOpen", next);
  if (next) close("trigger");
}

/** Download… asks which file before the sheet's export-zip goes out. */
const downloadOpen = ref(false);
const downloadUnbuiltExits = ref<UnbuiltRoomExit[]>([]);
const downloadScanStatus = ref<"pending" | "complete" | "incomplete" | "failed">("pending");
let downloadScanSeq = 0;
function openDownload(): void {
  close("stay");
  downloadUnbuiltExits.value = [];
  downloadScanStatus.value = "pending";
  downloadOpen.value = true;
  const seq = ++downloadScanSeq;
  void inspectUnbuiltExits()
    .then((scan) => {
      if (seq !== downloadScanSeq || !downloadOpen.value) return;
      downloadUnbuiltExits.value = [...scan.exits];
      downloadScanStatus.value = scan.status;
    })
    .catch(() => {
      if (seq === downloadScanSeq && downloadOpen.value) downloadScanStatus.value = "failed";
    });
}
/** The dialog replaced the sheet; its close returns focus to the gear. */
function onDownloadClosed(): void {
  downloadScanSeq++;
  trigger?.focus({ preventScroll: true });
}
async function onSealUnbuiltExits(): Promise<void> {
  const exits = downloadUnbuiltExits.value.slice();
  downloadOpen.value = false;
  if (exits.length === 0) return;
  const { buildSealExitsPrompt } = await import("../world/unbuiltExits.ts");
  bridge.openAgentPrompt(buildSealExitsPrompt(exits));
}

const saveFilesRequested = ref(false);
const saveFilesOpen = ref(false);
const saveFilesDisabledReason = computed(() => {
  if (state.profile === "2.001")
    return "PC booter 2.001 saves to floppy disk sectors; it has no standalone .SAV file.";
  if (state.powerUp.busy) return "Wait for the active agent task to finish.";
  if (state.historyView.active) return "Return to live play before using save files.";
  if (state.walkthrough.active) return "Stop the walkthrough before using save files.";
  return "";
});
function openSaveFiles(): void {
  if (saveFilesDisabledReason.value) return;
  close("stay");
  saveFilesRequested.value = true;
  saveFilesOpen.value = true;
}
function onSaveFilesClosed(reason: "done" | "imported"): void {
  if (reason === "imported" && state.phase === "running") {
    bridge.focusGameInput();
    return;
  }
  trigger?.focus({ preventScroll: true });
}

onBeforeUnmount(() => {
  window.removeEventListener("pointerdown", onOutsidePointerDown, true);
  window.removeEventListener("keydown", onWindowKeydown, true);
});

defineExpose({ toggle, close, open });
</script>

<template>
  <dialog
    ref="sheet"
    class="settings-sheet"
    aria-labelledby="settings-sheet-title"
    aria-modal="true"
    data-testid="settings-menu-menu"
    @focusout="onFocusOut"
  >
    <template v-if="open">
      <header class="settings-sheet__head">
        <h2 id="settings-sheet-title">Settings</h2>
        <UiIconButton icon="x" label="Close" size="sm" @click="close('game')" />
      </header>

      <section class="settings-sheet__group" aria-labelledby="settings-sound-display">
        <h3 id="settings-sound-display">Sound and display</h3>
        <UiSwitch
          class="settings-row"
          data-sheet-item
          data-audio-mute-control
          data-testid="toggle-mute"
          :model-value="!state.soundMuted"
          @update:model-value="onSoundToggle"
        >
          Sound<small>Linked to the game’s own sound setting</small>
        </UiSwitch>
        <div v-if="gpuBackend" class="settings-row settings-row--crt">
          <label :for="crtId">CRT<small>Scanlines, glow and curved glass in Play</small></label>
          <output :for="crtId" class="setting-value" data-testid="crt-value">{{
            CRT_STEPS[Math.round(crtAmount * 4)]
          }}</output>
          <input
            :id="crtId"
            type="range"
            data-testid="crt-amount"
            min="0"
            max="1"
            step="0.25"
            :value="crtAmount"
            :aria-valuetext="CRT_STEPS[Math.round(crtAmount * 4)]"
            aria-label="CRT"
            @input="emit('update:crtAmount', Number(($event.target as HTMLInputElement).value))"
          />
          <div class="crt-steps" aria-hidden="true">
            <span v-for="label in CRT_STEPS" :key="label">{{ label }}</span>
          </div>
        </div>
        <UiSwitch
          class="settings-row"
          data-testid="toggle-original-aspect"
          :model-value="originalAspect"
          @update:model-value="emit('update:originalAspect', $event)"
        >
          Original proportions<small>Pixels shaped as on the original monitor</small>
        </UiSwitch>
        <UiSwitch
          class="settings-row"
          data-testid="toggle-touch-controls"
          :model-value="touchControls"
          @update:model-value="emit('update:touchControls', $event)"
        >
          On-screen controls<small>Directions, keyboard and game keys</small>
        </UiSwitch>
      </section>

      <section
        v-if="state.phase === 'running' && shell.mode.value === 'create'"
        class="settings-sheet__group"
        aria-labelledby="settings-editor"
      >
        <h3 id="settings-editor">LOGIC editor</h3>
        <UiSwitch
          class="settings-row"
          :model-value="formatOnLeaving"
          @update:model-value="setFormatOnLeaving"
        >
          Format on leaving<small>Indent code when leaving the LOGIC editor</small>
        </UiSwitch>
      </section>

      <section class="settings-sheet__group" aria-labelledby="settings-ai">
        <h3 id="settings-ai">AI</h3>
        <button
          type="button"
          class="settings-row"
          data-testid="open-ai-settings"
          :disabled="aiSettingsUnavailable"
          @click="act(() => openAiSettings($event, 'header'))"
        >
          <span
            >AI settings…<small>{{ aiModelLabel }}</small></span
          >
          <span class="setting-value">Change</span>
        </button>
      </section>

      <section
        v-if="state.phase === 'running'"
        class="settings-sheet__group"
        aria-labelledby="settings-game"
      >
        <h3 id="settings-game">This game</h3>
        <button
          type="button"
          class="settings-row"
          data-testid="btn-download-game"
          :disabled="state.powerUp.busy"
          @click="openDownload"
        >
          <span>Download…<small>Project file, playable game or source files</small></span>
        </button>
        <button
          type="button"
          class="settings-row"
          data-testid="btn-save-files"
          :disabled="saveFilesDisabledReason !== ''"
          :title="saveFilesDisabledReason"
          @click="openSaveFiles"
        >
          <span>Save files…<small>Import or export an original .SAV file</small></span>
        </button>
        <button
          type="button"
          class="settings-row settings-row--danger"
          data-testid="btn-start-over"
          @click="act(() => emit('start-over'))"
        >
          <span>Start over<small>Earlier sessions stay on the timeline.</small></span>
        </button>
      </section>

      <section class="settings-sheet__group" aria-label="Advanced">
        <button
          type="button"
          class="settings-row"
          data-testid="settings-advanced"
          :aria-expanded="advanced"
          @click="advanced = !advanced"
        >
          <span>Advanced…<small>Sound chip, screen, controls and diagnostics</small></span>
          <UiIcon
            class="settings-row__chevron"
            :name="advanced ? 'chevron-up' : 'chevron-down'"
            :size="16"
          />
        </button>
        <div v-if="advanced" class="settings-sheet__advanced">
          <div
            class="settings-sheet__subgroup"
            role="group"
            aria-labelledby="settings-advanced-machine"
          >
            <p id="settings-advanced-machine" class="settings-sheet__subheading">Machine</p>
            <button
              type="button"
              class="settings-row"
              data-testid="toggle-sound-mode"
              :disabled="soundFamily(state.profile) !== 'pc'"
              @click="
                resumeAudio();
                setAudioMode(nextAudioMode(state.soundMode));
              "
            >
              <span
                >Sound chip<small>{{
                  soundChipLabel(soundFamily(state.profile), state.soundMode)
                }}</small></span
              >
              <span v-if="soundFamily(state.profile) === 'pc'" class="setting-value">Change</span>
            </button>
            <div
              v-if="state.phase === 'running' && soundFamily(state.profile) === 'amiga'"
              class="settings-row"
            >
              <label :for="amigaRegionId"
                >Amiga timing<small>Applies on the next start</small></label
              >
              <span class="setting-value">
                <UiSelect
                  :id="amigaRegionId"
                  size="sm"
                  :model-value="amigaRegion"
                  @update:model-value="setAmigaRegion"
                >
                  <option value="ntsc">NTSC (US)</option>
                  <option value="pal">PAL (Europe)</option>
                </UiSelect>
              </span>
            </div>
            <div v-if="state.phase === 'running' && pcDisplays.length > 1" class="settings-row">
              <label :for="pcDisplayId">Screen<small>Applies on the next start</small></label>
              <span class="setting-value">
                <UiSelect
                  :id="pcDisplayId"
                  size="sm"
                  :model-value="pcDisplay"
                  @update:model-value="setPcDisplay"
                >
                  <option value="ega">EGA (16 colours)</option>
                  <option value="cga-rgb">CGA (4 colours)</option>
                </UiSelect>
              </span>
            </div>
          </div>

          <div
            class="settings-sheet__subgroup"
            role="group"
            aria-labelledby="settings-advanced-controls"
          >
            <p id="settings-advanced-controls" class="settings-sheet__subheading">Controls</p>
            <UiSwitch
              class="settings-row"
              data-testid="toggle-arrow-diagonals"
              :model-value="arrowDiagonals"
              @update:model-value="setArrowDiagonals"
            >
              Arrow diagonals<small>Two arrows pressed together walk the diagonal</small>
            </UiSwitch>
            <UiSwitch
              class="settings-row"
              data-testid="toggle-click-walk"
              :model-value="clickWalk"
              @update:model-value="setClickWalk"
            >
              Click to walk<small>In a PC game, a click or tap on the picture walks there</small>
            </UiSwitch>
          </div>

          <div
            class="settings-sheet__subgroup"
            role="group"
            aria-labelledby="settings-advanced-diagnostics"
          >
            <p id="settings-advanced-diagnostics" class="settings-sheet__subheading">Diagnostics</p>
            <UiSwitch
              v-if="state.phase === 'running'"
              class="settings-row"
              data-testid="settings-inspect"
              :model-value="debugOpen"
              @update:model-value="onInspectorToggle"
            >
              Inspector<small>Priority layers, state and trace</small>
            </UiSwitch>
            <button
              type="button"
              class="settings-row"
              data-testid="settings-developer-activity"
              @click="
                close('trigger');
                emit('developer-activity');
              "
            >
              <span>Developer activity<small>Agent log, debug bundle and renderer</small></span>
            </button>
          </div>
        </div>
      </section>
    </template>
  </dialog>
  <GameDownloadDialog
    v-model:open="downloadOpen"
    :title="currentGame()?.title ?? 'This game'"
    :busy="exportBusy"
    :unbuilt-exits="downloadUnbuiltExits"
    :scan-status="downloadScanStatus"
    :can-seal-exits="currentGame()?.installed === false"
    test-id="settings-download-dialog"
    @choose="(kind) => emit('export-zip', kind)"
    @seal-exits="onSealUnbuiltExits"
    @closed="onDownloadClosed"
  />
  <SaveFilesDialog
    v-if="saveFilesRequested"
    v-model:open="saveFilesOpen"
    :title="currentGame()?.title ?? 'This game'"
    @closed="onSaveFilesClosed"
  />
</template>

<style scoped>
.settings-sheet {
  position: fixed;
  inset: calc(var(--shell-bar-h, 52px) + var(--space-2)) var(--space-3) auto auto;
  z-index: var(--z-popover);
  width: min(380px, calc(100vw - 2 * var(--space-3)));
  max-height: calc(100dvh - var(--shell-bar-h, 52px) - 2 * var(--space-3));
  margin: 0;
  padding: 0 0 var(--space-3);
  overflow-y: auto;
  box-sizing: border-box;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--surface-1);
  box-shadow: var(--shadow-pop);
  font: var(--text-md) / var(--leading) var(--font-sans);
}
/* The sheet drops in from under the bar (motion.css: sheets slide 8px). */
.settings-sheet[open] {
  animation: ui-sheet-in-down var(--duration) var(--ease-out);
}
@media (prefers-reduced-motion: reduce) {
  .settings-sheet[open] {
    animation: none;
  }
}
.settings-sheet__head {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--space-3) var(--space-3) var(--space-2) var(--space-5);
  border-bottom: 1px solid var(--hairline);
  background: var(--surface-1);
}
.settings-sheet__head + .settings-sheet__group {
  border-top: 0;
}
.settings-sheet__head h2 {
  margin: 0;
  font: var(--weight-semibold) var(--text-lg) / var(--leading-tight) var(--font-sans);
}
.settings-sheet__group {
  display: grid;
  gap: var(--space-0);
  padding: var(--space-2);
  border-top: 1px solid var(--hairline);
}
.settings-sheet__group h3 {
  margin: var(--space-1) var(--space-3);
  color: var(--ink-3);
  font: var(--weight-bold) var(--text-2xs) / 1 var(--font-sans);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.settings-sheet__advanced {
  display: grid;
  gap: var(--space-2);
  padding-top: var(--space-1);
}
.settings-sheet__subgroup {
  display: grid;
  gap: var(--space-0);
}
.settings-sheet__subheading {
  margin: var(--space-2) var(--space-3) var(--space-0);
  color: var(--ink-3);
  font: var(--weight-medium) var(--text-2xs) / 1 var(--font-sans);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.settings-sheet .settings-row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  width: 100%;
  min-height: 36px;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius);
  color: var(--ink);
  background: transparent;
  font: var(--weight-semibold) var(--text-md) / 1.35 var(--font-sans);
  text-align: left;
  cursor: pointer;
}
@media (pointer: coarse) {
  .settings-sheet .settings-row {
    min-height: var(--control-h-touch);
    padding: var(--space-3);
  }
}
.settings-sheet .settings-row:hover:not(:disabled) {
  background: var(--surface-3);
}
.settings-sheet .settings-row:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.settings-row small {
  display: block;
  color: var(--ink-3);
  font-size: var(--text-xs);
  font-weight: 400;
}
.settings-sheet .settings-row--crt {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--space-1) var(--space-3);
  cursor: default;
}
.settings-row--crt input {
  grid-column: 1 / -1;
  width: 100%;
  margin: 0;
  min-height: var(--control-h-sm);
  accent-color: var(--action);
  cursor: pointer;
}
.crt-steps {
  grid-column: 1 / -1;
  display: flex;
  justify-content: space-between;
  color: var(--ink-3);
  font-size: var(--text-xs);
  font-weight: 400;
}
.settings-row--danger {
  color: var(--danger);
}
.settings-row__chevron {
  margin-left: auto;
  color: var(--ink-3);
}
.setting-value {
  flex: none;
  margin-left: auto;
  color: var(--action);
  font-size: var(--text-xs);
  white-space: nowrap;
}
</style>
