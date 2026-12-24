<script setup lang="ts">
/**
 * The game walked into a room nobody has made yet and stands still. In Play
 * the way back is the last save point; in Create it is the room's Launch, as
 * the top bar runs it.
 */
import { computed, ref } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useShell } from "../shell/useShell.ts";
import { useWorkspaceEditor } from "../shell/workspaceEditor.ts";

const engine = useEngineApi();
const shell = useShell();
const editor = useWorkspaceEditor();
const room = computed(() => (engine.state.historyView.active ? null : engine.unbuiltRoom.value));
const leaving = ref(false);
async function goBack(): Promise<void> {
  leaving.value = true;
  try {
    await engine.reloadFromStorage();
  } finally {
    leaving.value = false;
  }
}
</script>

<template>
  <UiToast v-if="room !== null" tone="warn" data-testid="unbuilt-room-note">
    <template v-if="shell.mode.value === 'create'">
      <span>Room {{ room }} isn't built yet.</span>
      <UiButton
        v-if="!editor.readOnly.value && editor.actionRoom.value !== undefined"
        size="sm"
        :disabled="editor.busy.value"
        @click="editor.update.value?.()"
        >{{ editor.changeCount.value > 0 ? "Update and restart" : "Restart" }}</UiButton
      >
    </template>
    <template v-else>
      <span>This room isn't built yet.</span>
      <UiButton size="sm" :disabled="leaving" @click="goBack">Go back</UiButton>
    </template>
  </UiToast>
</template>
