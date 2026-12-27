<script setup lang="ts">
import { numberedLabel } from "../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "./useProjectLabels.ts";
import { VOCABULARY } from "../../../src/vocabulary.ts";
/**
 * The in-game top bar: back to Home, the game and its current room, the
 * Play | Create switch, and the player's tools — world map, the game's own
 * save and restore, help and the settings sheet. Dialogs live in GameHeader;
 * this bar only asks for them. A blank game (no start-up LOGIC yet) shows the
 * same bar in Create, with the tools that need a running game disabled.
 */
import { computed } from "vue";
import WorkspaceAction from "./WorkspaceAction.vue";
import ActionMenu from "../ui/ActionMenu.vue";
import UiButton from "../ui/UiButton.vue";
import UiChip from "../ui/UiChip.vue";
import { useCreateWorkspace } from "./useCreateWorkspace.ts";
import { useWorkspaceEditor } from "./workspaceEditor.ts";
import UiIconButton from "../ui/UiIconButton.vue";
import { keyLabel } from "../ui/keyLabel.ts";
import { useOptionalCommands } from "./commands/commandContext.ts";
import UiSegmented from "../ui/UiSegmented.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { gameShortcuts } from "../play/gameControls.ts";
import { NEVER_SAVED_MESSAGE } from "../project/projectTransaction.ts";
import { modalWaitsOnClock } from "../engine/useEngineTypes.ts";
import { hasWalkthrough } from "../walkthrough/walkthrough.ts";
import { useShell, type ShellMode } from "./useShell.ts";
import { useGameLibrary } from "../library/useGameLibrary.ts";

const { settingsOpen, blank = undefined } = defineProps<{
  settingsOpen: boolean;
  /** The title of a game with no start-up LOGIC yet: Create shows it with nothing to run. */
  blank?: string | undefined;
}>();
const emit = defineEmits<{
  exit: [];
  agent: [];
  settings: [trigger: HTMLElement];
  "help-guide": [];
  "keyboard-shortcuts": [];
  controls: [];
  "trigger-key": [code: number];
  "start-walkthrough": [alias: string];
}>();
const labels = useProjectLabels();

const { state, currentGame, getBootedGame, roomMap, retryProjectSave } = useEngineApi();
const { identityTitle } = useGameLibrary();
const shell = useShell();
const commands = useOptionalCommands();
const editor = useWorkspaceEditor();
const workspace = useCreateWorkspace();
const partsShortcut = keyLabel("Mod+B");
/** A touch screen has no keys to name. */
const agentShortcut = matchMedia("(pointer: coarse)").matches ? "" : ` (${keyLabel("Mod+I")})`;
const partsVisible = computed(() =>
  editor.phoneFrame.value
    ? editor.partsOpen.value
    : !editor.focus.value &&
      !(workspace.compactAgent.value && !editor.partsOpen.value) &&
      (!workspace.collapsed.left || editor.partsOpen.value),
);

function showMap(): void {
  roomMap.openMap({ experience: shell.mode.value });
}

const game = computed(() => {
  // A remix renames and re-identifies the running game without a phase change.
  void state.patchTick;
  void state.phase;
  return currentGame();
});
const roomLabel = computed(() => {
  // A blank game has no running engine, so no room map yet.
  if (blank !== undefined) return "";
  const room = roomMap.currentRoom.value;
  return room !== null && room > 0 ? numberedLabel("room", room, labels.value, "row") : "";
});
const originLabel = computed(() => {
  void state.patchTick;
  void state.phase;
  const library = getBootedGame()?.authoredGame?.library;
  const parent = library?.source === "remix" ? library.parent : game.value?.parent;
  return parent ? `Your copy of ${identityTitle(parent)}` : "";
});

const mode = computed<ShellMode>({
  get: () => (blank === undefined ? shell.mode.value : "create"),
  set: (next) => shell.setMode(next),
});
const modes = computed(() => [
  {
    value: "play" as const,
    label: "Play",
    disabled: blank !== undefined || state.walkthrough.active || state.historyView.active,
  },
  {
    value: "create" as const,
    label: "Create",
    disabled:
      blank === undefined &&
      (!shell.createAvailable.value ||
        state.powerUp.busy ||
        state.walkthrough.active ||
        state.historyView.active),
  },
]);

const saveOk = computed(
  () => blank !== undefined || ["Saved", "Draft saved"].includes(editor.save.value),
);
const saveText = computed(() => {
  if (blank !== undefined) return "Saved";
  const said = (text: string): boolean => editor.save.value.startsWith(text);
  if (state.projectRemoved === NEVER_SAVED_MESSAGE) return "Not saved";
  if (state.projectRemoved || said("This project was removed")) return "Project removed";
  if (state.staleTab || said("Changed in another tab")) return "Changed in another tab";
  return editor.readOnly.value ? "Read-only" : editor.save.value;
});
const saveFailed = computed(
  () => blank === undefined && saveText.value === "Could not save. Retry",
);

/** A phone says it over the game, which an update shows: a row over the editor would move the work. */
const updateShown = computed(() => !editor.phoneFrame.value || editor.phonePlaytest.value);

/** The game's own save and restore, as it registered them (menu items or keys). */
const saveShortcuts = computed(() =>
  gameShortcuts(state.controls).filter((shortcut) => /\b(save|restore)\b/i.test(shortcut.label)),
);
const shortcutsBlocked = computed(
  () =>
    state.paused ||
    (state.modal !== null && !modalWaitsOnClock(state.modal)) ||
    state.prompt !== null ||
    state.textMode ||
    state.walkthrough.active ||
    state.historyView.active,
);
</script>

<template>
  <header class="play-bar" :class="{ 'play-bar--create': mode === 'create' }" data-shell-keys>
    <nav class="play-bar__nav" aria-label="App options">
      <UiIconButton
        icon="chevron-left"
        :label="state.leaving ? 'Saving…' : 'Back to library'"
        data-testid="btn-exit"
        :disabled="state.powerUp.busy || state.leaving"
        @click="emit('exit')"
      />
      <div class="play-bar__title">
        <h1 class="play-bar__game">{{ blank ?? game?.title ?? "AGI IS HERE" }}</h1>
        <div v-if="roomLabel || originLabel" class="play-bar__subtitle">
          <span v-if="roomLabel" class="play-bar__room" data-testid="play-room">{{
            roomLabel
          }}</span>
          <span v-if="roomLabel && originLabel" class="play-bar__sep" aria-hidden="true">·</span>
          <span v-if="originLabel" class="play-bar__room" data-testid="play-origin">{{
            originLabel
          }}</span>
        </div>
      </div>
      <UiButton
        v-if="mode === 'create' || saveFailed"
        size="sm"
        variant="ghost"
        data-testid="workspace-saved"
        :class="{ 'is-trouble': !/^(Saved|Draft saved|.*…)$/.test(saveText) }"
        :title="
          blank !== undefined
            ? 'Saved'
            : saveOk && !editor.readOnly.value
              ? `${editor.save.value} · View history`
              : editor.save.value
        "
        @click="
          blank !== undefined
            ? undefined
            : saveFailed
              ? retryProjectSave().catch(() => {})
              : (editor.history.value = !editor.history.value)
        "
        ><UiChip :tone="saveOk ? 'ok' : 'warn'" dot>{{ saveText }}</UiChip></UiButton
      >
      <span
        v-if="editor.changeCount.value"
        class="play-bar__pending"
        data-testid="workspace-pending"
        :title="`${editor.changeCount.value} ${editor.changeCount.value === 1 ? 'change' : 'changes'} not in the game yet`"
        >{{ editor.changeCount.value }} pending</span
      >
      <span
        v-else-if="editor.updateResult.value && mode === 'create' && updateShown"
        class="play-bar__pending"
        data-testid="workspace-updated"
        >{{ editor.updateResult.value }} ·
        <button type="button" aria-label="Undo change" @click="editor.step('undo')">
          Undo
        </button></span
      >
      <WorkspaceAction
        v-if="blank === undefined && (mode === 'create' || editor.changeCount.value)"
        class="play-bar__update"
      />
      <UiSegmented v-model="mode" class="play-bar__modes" label="Mode" :options="modes" />
      <div class="play-bar__actions">
        <template v-if="mode === 'create'">
          <UiIconButton
            icon="panel-left"
            label="Parts"
            :title="`Toggle parts list (${partsShortcut})`"
            :pressed="partsVisible"
            class="play-bar__parts"
            data-testid="workspace-parts"
            @click="workspace.toggleParts"
          />
          <UiIconButton
            icon="undo"
            label="Undo"
            :title="VOCABULARY.undo.help"
            data-testid="workspace-undo"
            :disabled="
              blank !== undefined ||
              editor.readOnly.value ||
              !editor.canUndo.value ||
              (editor.busy.value && !editor.stepsWait.value)
            "
            @click="editor.step('undo')"
          />
          <UiIconButton
            icon="redo"
            label="Redo"
            :title="VOCABULARY.redo.help"
            data-testid="workspace-redo"
            :disabled="
              blank !== undefined ||
              editor.readOnly.value ||
              !editor.canRedo.value ||
              (editor.busy.value && !editor.stepsWait.value)
            "
            @click="editor.step('redo')"
          />
          <UiButton
            size="sm"
            variant="ghost"
            icon="sparkles"
            aria-label="Agent"
            :aria-pressed="state.powerUp.open"
            data-testid="workspace-agent"
            :title="`Ask questions or describe changes to your game.${agentShortcut}`"
            :disabled="
              blank === undefined &&
              !commands?.commands.value.some((command) => command.id === 'agent.focus')
            "
            @click="blank === undefined ? commands?.execute('agent.focus') : emit('agent')"
            >Agent</UiButton
          >
        </template>
        <UiIconButton
          icon="map"
          label="World map"
          data-testid="btn-world-map"
          :disabled="blank !== undefined"
          @click="showMap"
        />
        <ActionMenu label="Save or restore" icon-only icon="save" :disabled="blank !== undefined">
          <button
            v-for="shortcut in saveShortcuts"
            :key="shortcut.key"
            type="button"
            role="menuitem"
            :data-key="shortcut.key"
            :disabled="shortcut.disabled || shortcutsBlocked"
            @click="emit('trigger-key', shortcut.key)"
          >
            <span
              >{{ shortcut.label
              }}<small v-if="shortcut.keyLabel">{{ shortcut.keyLabel }}</small></span
            >
          </button>
          <button v-if="!saveShortcuts.length" type="button" role="menuitem" disabled>
            <span
              >No save shortcut<small>Use the game’s own command, such as “save game”</small></span
            >
          </button>
        </ActionMenu>
        <ActionMenu label="Help" test-id="help-menu" icon-only icon="help">
          <button
            type="button"
            role="menuitem"
            data-testid="btn-help-guide"
            @click="emit('help-guide')"
          >
            <span>Help guide</span>
          </button>
          <button
            v-if="commands?.commands.value.length"
            type="button"
            role="menuitem"
            data-testid="btn-keyboard-shortcuts"
            @click="emit('keyboard-shortcuts')"
          >
            <span>Keyboard shortcuts</span>
          </button>
          <button
            type="button"
            role="menuitem"
            data-testid="btn-game-controls"
            :disabled="blank !== undefined"
            @click="emit('controls')"
          >
            <span>Game controls</span>
          </button>
          <button
            v-if="hasWalkthrough(game?.revision ?? '') && !state.walkthrough.active && game?.alias"
            type="button"
            role="menuitem"
            data-testid="btn-run-walkthrough"
            @click="emit('start-walkthrough', game.alias)"
          >
            <span
              >Watch walkthrough<small
                >A recorded playthrough that shows puzzle solutions</small
              ></span
            >
          </button>
        </ActionMenu>
        <UiIconButton
          icon="settings"
          label="Settings"
          data-testid="settings-menu"
          aria-haspopup="dialog"
          :aria-expanded="settingsOpen"
          @click="emit('settings', $event.currentTarget as HTMLElement)"
        />
      </div>
    </nav>
  </header>
</template>

<style scoped>
.play-bar__pending {
  color: var(--ink-3);
  font: var(--text-xs) var(--font-sans);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.play-bar__pending button {
  color: var(--action);
  border: 0;
  background: transparent;
  font: inherit;
  cursor: pointer;
}
.play-bar__update {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.play-bar {
  flex: none;
  height: var(--shell-bar-h);
  box-sizing: border-box;
  padding: 0 var(--space-4);
  border-bottom: 1px solid var(--hairline);
  background: var(--surface-0);
}
.play-bar__nav {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  height: 100%;
}
.play-bar__title {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  line-height: var(--leading-tight);
}
/* The game's name keeps a few letters beside a long action and its pending note. */
@media (min-width: 601px) {
  .play-bar__title {
    min-width: 5rem;
  }
}
.play-bar__game {
  margin: 0;
  overflow: hidden;
  color: var(--ink);
  font: var(--weight-semibold) var(--text-md) / var(--leading-tight) var(--font-sans);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.play-bar__subtitle {
  display: flex;
  align-items: baseline;
  gap: var(--space-1);
  min-width: 0;
  overflow: hidden;
}
.play-bar__sep {
  flex: none;
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.play-bar__room {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.play-bar__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--space-1);
}
/* A phone in Play has two rows: identity and Update, then the tools. */
@media (max-width: 600px) {
  .play-bar:not(.play-bar--create) {
    height: auto;
    padding: var(--space-1) var(--space-2);
  }
  .play-bar:not(.play-bar--create) .play-bar__nav {
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .play-bar:not(.play-bar--create) [data-testid="workspace-saved"].is-trouble {
    order: 1;
    flex-basis: 100%;
    justify-content: flex-start;
    min-height: var(--control-h-touch);
    padding-inline: var(--space-2);
  }
  .play-bar:not(.play-bar--create) .play-bar__actions {
    order: 2;
    flex-basis: 100%;
    gap: 0;
  }
  /* What waits takes the room's place under the game's name, so the name keeps its width. */
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) > * {
    grid-row: 1 / 3;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) .play-bar__title {
    display: contents;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) .play-bar__subtitle {
    display: none;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) .play-bar__game {
    grid-area: 1 / 2;
    align-self: end;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) .play-bar__pending {
    grid-area: 2 / 2;
    align-self: start;
  }
  .play-bar:not(.play-bar--create)
    .play-bar__nav:has(.play-bar__pending)
    [data-testid="workspace-saved"].is-trouble {
    grid-area: 3 / 1 / 4 / -1;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) .play-bar__actions {
    grid-area: 3 / 1 / 4 / -1;
  }
  .play-bar:not(.play-bar--create)
    .play-bar__nav:has(.play-bar__pending):has(.is-trouble)
    .play-bar__actions {
    grid-area: 4 / 1 / 5 / -1;
  }
  .play-bar:not(.play-bar--create) .play-bar__nav:has(.play-bar__pending) :deep(.ui-seg__item) {
    padding-inline: var(--space-3);
  }
}
/* A phone in Create has one row. The save state stands under the game's name: a dot while a note
   shares the line, and always its words when something is wrong. */
@media (max-width: 600px), (max-width: 959px) and (max-height: 440px) {
  .play-bar--create {
    padding: 0 var(--space-1);
  }
  .play-bar--create .play-bar__nav {
    display: grid;
    grid-template: 1fr 1fr / auto auto minmax(0, 1fr) auto auto auto;
    gap: 0 var(--space-1);
  }
  .play-bar--create .play-bar__nav > * {
    grid-row: 1 / 3;
  }
  .play-bar--create .play-bar__title {
    display: contents;
  }
  .play-bar--create .play-bar__game {
    grid-area: 1 / 2 / 2 / 4;
    align-self: end;
  }
  .play-bar--create .play-bar__subtitle,
  .play-bar--create .play-bar__pending {
    grid-area: 2 / 3;
  }
  .play-bar--create [data-testid="play-room"],
  .play-bar--create .play-bar__sep,
  .play-bar--create .play-bar__nav:has([data-testid="workspace-pending"]) .play-bar__subtitle {
    display: none;
  }
  /* The name above it is part of the target. */
  .play-bar--create [data-testid="workspace-saved"] {
    position: relative;
    grid-area: 2 / 2;
    justify-content: start;
    min-width: 24px;
    min-height: 24px;
    padding: 0;
  }
  .play-bar--create [data-testid="workspace-saved"]:not(.is-trouble)::after {
    content: "";
    position: absolute;
    inset: -24px 0 0;
  }
  .play-bar--create [data-testid="workspace-saved"] :deep(.ui-chip) {
    padding: 0;
    border: 0;
  }
  .play-bar--create
    .play-bar__nav:has([data-testid="workspace-pending"], [data-testid="play-origin"])
    :deep(.ui-chip--ok) {
    width: 11px;
    overflow: hidden;
  }
  /* Something wrong takes a row of its own, and so does what an update did, with its Undo. */
  .play-bar--create:has(.is-trouble, [data-testid="workspace-updated"]) {
    height: auto;
  }
  .play-bar--create .play-bar__nav:has(.is-trouble, [data-testid="workspace-updated"]) {
    grid-template-rows: 26px 25px auto auto;
  }
  .play-bar--create [data-testid="workspace-updated"] {
    grid-area: 4 / 1 / 5 / -1;
    padding-inline: var(--space-4);
    line-height: 28px;
  }
  .play-bar--create [data-testid="workspace-saved"].is-trouble {
    grid-area: 3 / 1 / 4 / -1;
    min-height: var(--control-h-touch);
    padding-inline: var(--space-4);
  }
  .play-bar--create .play-bar__actions {
    gap: 0;
  }
  .play-bar--create .play-bar__modes :deep(.ui-seg__item) {
    padding-inline: var(--space-3);
  }
  [data-testid="workspace-agent"] {
    width: var(--control-h-touch);
    padding: 0;
  }
  [data-testid="workspace-agent"] :deep(.ui-btn__label) {
    display: none;
  }
}
/* Upright, the tools stand at the bottom under a thumb, just above an open keyboard. */
@media (max-width: 600px) {
  .play-bar--create .play-bar__actions {
    position: absolute;
    inset: auto 0 0;
    align-items: center;
    justify-content: space-around;
    box-sizing: border-box;
    height: var(--phone-bar-h);
    padding-bottom: env(safe-area-inset-bottom, 0px);
    border-top: 1px solid var(--hairline);
    background: var(--surface-0);
  }
}
</style>
