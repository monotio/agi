<script setup lang="ts">
/**
 * The one Download dialog: Project file (full backup) first, Playable game
 * (standard Sierra AGI archive) second, plus a conditional alert only when
 * compiled LOGIC exits actually target unbuilt rooms.
 */
import { computed, watch } from "vue";
import type { UnbuiltRoomExit } from "../../../src/agent/roomFlow.ts";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiIcon from "../ui/UiIcon.vue";

const {
  title,
  busy,
  unbuiltExits = [],
  scanStatus = "complete",
  error = "",
  canSealExits = false,
  testId = "game-download-dialog",
} = defineProps<{
  /** The game's name, shown under the Download heading. */
  title: string;
  /** A download is running: both choices disable until it finishes. */
  busy: boolean;
  /** Compiled LOGIC `new.room` exits targeting absent rooms. */
  unbuiltExits?: readonly UnbuiltRoomExit[];
  /** Status of the asynchronous unbuilt-exit inspection. */
  scanStatus?: "pending" | "complete" | "incomplete" | "failed";
  /** Export failure message; keeps the dialog open when non-empty. */
  error?: string;
  /** True when the dialog can hand the unbuilt exits straight to the Agent. */
  canSealExits?: boolean;
  /** The sheet's dialog takes its own test id so card and sheet never collide. */
  testId?: string;
}>();
const emit = defineEmits<{
  /** `project` picks the project file; otherwise the playable game. */
  choose: [project: boolean];
  /** Open the Agent with a targeted request to seal unbuilt room exits. */
  sealExits: [];
  closed: [];
}>();
const open = defineModel<boolean>("open", { required: true });

const missingRooms = computed(() => {
  const unique = [...new Set(unbuiltExits.map((exit) => exit.to))].sort((a, b) => a - b);
  return unique;
});

const unbuiltHeading = computed(() => {
  const count = unbuiltExits.length;
  const rooms = missingRooms.value.map((num) => `Room ${num}`);
  const listed =
    rooms.length <= 3 ? rooms.join(", ") : `${rooms.slice(0, 3).join(", ")} +${rooms.length - 3}`;
  const exitLabel = count === 1 ? "1 exit leads" : `${count} exits lead`;
  const roomNoun = rooms.length === 1 ? "an unbuilt room" : "unbuilt rooms";
  return `Some exits may need attention: ${exitLabel} to ${roomNoun} (${listed}).`;
});

// A started download closes the dialog only when it succeeds without an error.
watch(
  () => busy,
  (now, before) => {
    if (before && !now && !error) open.value = false;
  },
);
</script>

<template>
  <UiDialog
    v-model:open="open"
    title="Download"
    size="sm"
    :data-testid="testId"
    @closed="emit('closed')"
  >
    <p class="download-subtitle">{{ title }}</p>
    <div class="download-choices">
      <button
        type="button"
        class="download-choice download-choice--primary"
        data-testid="download-library-game"
        :disabled="busy"
        @click="emit('choose', true)"
      >
        <span class="download-choice__body">
          <span class="download-choice__head">
            <strong>Project file</strong>
            <span class="download-choice__format">ZIP</span>
          </span>
          <small>
            Full backup with your edits, saves, chats and history. Import it here to keep building.
          </small>
        </span>
        <UiIcon name="download" :size="18" class="download-choice__icon" />
      </button>
      <button
        type="button"
        class="download-choice"
        data-testid="export-library-game"
        :disabled="busy"
        @click="emit('choose', false)"
      >
        <span class="download-choice__body">
          <span class="download-choice__head">
            <strong>Playable game</strong>
            <span class="download-choice__format">ZIP</span>
          </span>
          <small>
            Standard Sierra AGI files to share or play in original Sierra interpreters or modern
            engines.
          </small>
        </span>
        <UiIcon name="download" :size="18" class="download-choice__icon" />
      </button>
    </div>
    <div
      v-if="unbuiltExits.length > 0"
      class="download-warning"
      role="status"
      data-testid="export-work-in-progress"
    >
      <p class="download-warning__title">{{ unbuiltHeading }}</p>
      <p class="download-warning__body">
        Walking through an unbuilt exit in another interpreter stops the game.
      </p>
      <UiButton
        v-if="canSealExits"
        size="sm"
        class="download-warning__action"
        data-testid="seal-unbuilt-exits"
        :disabled="busy"
        @click="emit('sealExits')"
      >
        Ask Agent to seal unfinished exits
      </UiButton>
    </div>
    <p
      v-else-if="scanStatus === 'incomplete' || scanStatus === 'failed'"
      class="download-scan-note"
      role="status"
      data-testid="export-scan-incomplete"
    >
      Could not check every exit automatically.
    </p>
    <p v-if="error" role="alert" class="download-error" data-testid="download-error">
      {{ error }}
    </p>
    <p v-if="busy" role="status" class="download-progress">Preparing the download…</p>
    <template #footer>
      <UiButton data-testid="download-cancel" @click="open = false">Cancel</UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.download-subtitle {
  margin: 0 0 var(--space-3);
  color: var(--ink-2);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.download-choices {
  display: grid;
  gap: var(--space-2);
}
.download-choice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  width: 100%;
  min-height: var(--control-h-touch);
  box-sizing: border-box;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-2);
  font: var(--weight-semibold) var(--text-md) / var(--leading-tight) var(--font-sans);
  text-align: left;
  cursor: pointer;
  transition:
    background-color var(--duration-fast) var(--ease-out),
    border-color var(--duration-fast) var(--ease-out);
}
.download-choice:hover:not(:disabled),
.download-choice:focus-visible {
  background: var(--surface-3);
  border-color: var(--action-line);
}
.download-choice--primary {
  border-color: var(--action-line);
}
.download-choice--primary strong {
  color: var(--action);
}
.download-choice:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
.download-choice__body {
  display: grid;
  gap: var(--space-1);
  min-width: 0;
}
.download-choice__head {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
}
.download-choice__format {
  padding: 0 var(--space-1);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  font-weight: var(--weight-medium);
  letter-spacing: var(--tracking-caps);
}
.download-choice small {
  display: block;
  color: var(--ink-2);
  font-size: var(--text-xs);
  font-weight: 400;
  line-height: var(--leading);
}
.download-choice__icon {
  color: var(--ink-3);
  flex-shrink: 0;
}
.download-choice:hover:not(:disabled) .download-choice__icon,
.download-choice--primary .download-choice__icon {
  color: var(--action);
}
.download-warning {
  margin-top: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--warn-line);
  border-radius: var(--radius);
  background: var(--warn-soft);
  color: var(--ink);
  font-size: var(--text-xs);
  line-height: var(--leading);
}
.download-warning__title {
  margin: 0;
  color: var(--warn);
  font-weight: var(--weight-semibold);
}
.download-warning__body {
  margin: var(--space-1) 0 0;
  color: var(--ink-2);
}
.download-warning__action {
  margin-top: var(--space-3);
}
.download-scan-note {
  margin: var(--space-3) 0 0;
  color: var(--ink-3);
  font-size: var(--text-xs);
  line-height: var(--leading);
}
.download-error {
  margin: var(--space-3) 0 0;
  color: var(--danger);
  font-size: var(--text-xs);
  line-height: var(--leading);
}
.download-progress {
  margin: var(--space-3) 0 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
}
</style>
