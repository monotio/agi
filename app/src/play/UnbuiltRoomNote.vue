<script setup lang="ts">
/**
 * The game walked into a room nobody has made yet and stands still. In Play
 * the ways out are the last save point and, where that leads here again, a
 * fresh start. In Create it is the room's Launch, as the top bar runs it, until
 * the person chooses Play: then Play's own two ways out lead there.
 */
import { computed, ref } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { gameStorageKey } from "../project/gameTypes.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShell } from "../shell/useShell.ts";
import { useWorkspaceEditor } from "../shell/workspaceEditor.ts";

const engine = useEngineApi();
const { state } = engine;
const { llmConfig } = useAiSettings();
const shell = useShell();
const editor = useWorkspaceEditor();
const room = computed(() =>
  state.historyView.active ? null : (state.returnRoom ?? engine.unbuiltRoom.value),
);
const creating = computed(() => shell.mode.value === "create");
const leaving = ref(false);
async function startOver(): Promise<void> {
  const game = engine.currentGame();
  if (!game) return;
  await engine.resumeAudio();
  await engine.startOver(game.progressTarget?.locator ?? gameStorageKey(game), llmConfig());
}
async function leave(way: () => Promise<unknown>): Promise<void> {
  leaving.value = true;
  try {
    await editor.flush.value?.();
    await way();
    shell.setMode("play");
  } catch (error) {
    state.entryProblem = error instanceof Error ? error.message : String(error);
  } finally {
    leaving.value = false;
  }
}
</script>

<template>
  <UiToast v-if="room !== null" tone="warn" data-testid="unbuilt-room-note">
    <span>{{ creating ? `Room ${room}` : "This room" }} isn't built yet.</span>
    <template v-if="!creating || state.returnRoom !== null">
      <UiButton size="sm" :disabled="leaving" @click="leave(engine.reloadFromStorage)"
        >Go back</UiButton
      >
      <UiButton size="sm" :disabled="leaving" @click="leave(startOver)">Start over</UiButton>
    </template>
    <UiButton
      v-else-if="!editor.readOnly.value && editor.actionRoom.value !== undefined"
      size="sm"
      :disabled="editor.busy.value"
      @click="editor.update.value?.(true)"
      >{{ editor.changeCount.value > 0 ? "Update and restart" : "Restart" }}</UiButton
    >
  </UiToast>
</template>
