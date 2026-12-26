<script setup lang="ts">
/**
 * Read-only actions live in the shell so Focus and phone layouts keep them
 * visible while the game stage is hidden.
 */
import { computed } from "vue";
import { useShellBridge } from "../shell/shellBridge.ts";
import { useWorkspaceEditor } from "../shell/workspaceEditor.ts";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useGameLibrary } from "../library/useGameLibrary.ts";
import { NEVER_SAVED_MESSAGE } from "../project/projectTransaction.ts";

const engine = useEngineApi();
const editor = useWorkspaceEditor();
const bridge = useShellBridge();
const { state } = engine;
const { exportBusy, onExportAgiZip } = useGameLibrary();
/** Only this page has the game: there are no other edits, and nothing to reload. */
const neverSaved = computed(() => state.projectRemoved === NEVER_SAVED_MESSAGE);
/** Exit's question says it too, with the same ways out. */
const exitAsks = computed(() => neverSaved.value && editor.exitRefusal.value);

async function reload(): Promise<void> {
  state.staleTab = false;
  state.powerUp.offerReload = false;
  await engine.reloadFromStorage();
  // The other tab keeps the game, so this one still has its edits to download.
  if (state.takeBack === "kept") state.staleTab = true;
}
</script>

<template>
  <UiToast
    v-if="state.projectRemoved && state.phase === 'running' && !exitAsks"
    tone="warn"
    data-testid="removed-tab-note"
  >
    <span class="read-only-message">{{ state.projectRemoved }}</span>
    <UiButton v-if="!neverSaved" size="sm" @click="editor.downloadUnsavedEdits">
      Download unsaved edits
    </UiButton>
    <UiButton
      size="sm"
      data-testid="removed-tab-download"
      :disabled="exportBusy"
      @click="onExportAgiZip(true, 'project')"
    >
      Download game
    </UiButton>
    <UiButton v-if="!neverSaved" size="sm" @click="reload">Reload</UiButton>
    <UiButton size="sm" data-testid="removed-tab-leave" @click="bridge.leaveGame()">
      Exit
    </UiButton>
  </UiToast>
  <UiToast
    v-else-if="state.staleTab && state.phase === 'running'"
    tone="warn"
    data-testid="stale-tab-note"
  >
    <span class="read-only-message">
      Changed in another tab. Editing is paused. Download your unsaved edits, then reload.
    </span>
    <UiButton size="sm" @click="editor.downloadUnsavedEdits">Download unsaved edits</UiButton>
    <UiButton size="sm" @click="onExportAgiZip(true, 'project')">Download game</UiButton>
    <UiButton size="sm" @click="reload">Reload</UiButton>
    <UiButton size="sm" @click="bridge.leaveGame()">Exit</UiButton>
  </UiToast>
</template>

<style scoped>
.ui-toast {
  max-width: 100%;
  box-sizing: border-box;
  margin: 0;
}
.read-only-message {
  flex-basis: 100%;
}
</style>
