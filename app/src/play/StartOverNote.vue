<script setup lang="ts">
/**
 * The stage's note after a Start over that left earlier sessions on the
 * timeline: Undo start over returns to where the last one ended. It never
 * takes focus; its button is in the tab order. The note's lifetime lives
 * in useStartOverNote; afterwards the timeline's mark where the game
 * started over is the way back.
 */
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useShellBridge } from "../shell/shellBridge.ts";

const engine = useEngineApi();
const bridge = useShellBridge();
const { state } = engine;

function undoStartOver(): void {
  if (!bridge.roomKeepsGame()) void engine.undoStartOver();
}
</script>

<template>
  <UiToast
    v-if="state.startOverNote && state.phase === 'running'"
    dismissible
    data-testid="start-over-note"
    @dismiss="engine.dismissStartOverNote()"
  >
    Started over.
    <UiButton size="sm" data-testid="btn-undo-start-over" @click="undoStartOver">
      Undo start over
    </UiButton>
  </UiToast>
</template>
