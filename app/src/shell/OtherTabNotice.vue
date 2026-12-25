<script setup lang="ts">
/**
 * Another tab has this game: what this tab can do about it. App.vue shows it over the game, and
 * Create shows it above the open editor while the game is out of sight.
 */
import { useEngineApi } from "../engine/engineContext.ts";
import { PROJECT_OPEN_ELSEWHERE } from "../project/projectOwner.ts";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useWorkspaceEditor } from "./workspaceEditor.ts";

const { state, takePlayBack } = useEngineApi();
const { downloadUnsavedEdits } = useWorkspaceEditor();
</script>

<template>
  <UiToast tone="warn" data-testid="other-tab-notice">
    <template v-if="state.takeBack === 'unsaved'">
      <span
        >This tab could not save its unsaved edits, so it still shows its own version. Download
        them, or retry.</span
      >
      <UiButton size="sm" @click="downloadUnsavedEdits">Download unsaved edits</UiButton>
      <UiButton size="sm" @click="takePlayBack">Retry</UiButton>
    </template>
    <span v-else-if="state.takeBack === 'busy'">Opening this game as it was last saved.</span>
    <template v-else-if="state.takeBack === 'kept'">
      <span>{{ PROJECT_OPEN_ELSEWHERE }}</span>
      <UiButton size="sm" @click="takePlayBack">Try again</UiButton>
    </template>
    <template v-else>
      <span>This game is open in another tab.</span>
      <UiButton size="sm" @click="takePlayBack">Take back</UiButton>
    </template>
  </UiToast>
</template>
