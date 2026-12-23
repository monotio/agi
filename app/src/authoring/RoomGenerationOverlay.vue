<script setup lang="ts">
import { computed } from "vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { formatSpent } from "../agent/reportedSpend.ts";
import { pauseActions } from "../agent/agentTaskPresentation.ts";
import { agentActivity } from "./agentActivity.ts";
import { useShellBridge } from "../shell/shellBridge.ts";
import UiButton from "../ui/UiButton.vue";

const engine = useEngineApi();
const { state, stopAgent, stopRoomGeneration, retryRoomGeneration, continueAgent } = engine;
const { taskBudget, openAiSettings } = useAiSettings();
const bridge = useShellBridge();
const generation = computed(() => state.roomGeneration);
const visible = computed(
  () =>
    generation.value &&
    (generation.value.busy ||
      generation.value.error ||
      engine.roomMap.currentRoom.value !== generation.value.room),
);
const activity = computed(() => {
  const latest = state.agentLog.findLast(
    (entry) => (entry.seq ?? 0) >= (generation.value?.feedStartSeq ?? 0),
  );
  return agentActivity(latest, "Building the next room…", state.agentTask?.progress?.tool);
});
const offers = computed(() =>
  pauseActions(generation.value?.error ? generation.value.failure : state.agentTask?.pause),
);
const waits = computed(() => !!generation.value?.error || state.agentTask?.status === "paused");
const spend = computed(() => {
  const task = state.agentTask;
  return formatSpent({
    amount: task?.spent ?? 0,
    budget: task?.budget ?? taskBudget.value,
    priceKnown: task?.priceKnown ?? true,
    incomplete: task?.usageIncomplete ?? false,
  });
});
/** Stop keeps what the task made so far; before the task starts there is nothing to keep. */
function stop() {
  if (state.agentTask?.status === "running") stopAgent();
  else stopRoomGeneration();
}
</script>

<template>
  <section
    v-if="visible"
    class="room-generation"
    data-testid="room-generation"
    aria-label="Room generation"
    @click.stop
    @pointerdown.stop
    @keydown.stop
  >
    <div class="room-generation__card">
      <h2>Creating the next room</h2>
      <p v-if="generation?.error" role="alert" data-testid="room-generation-error">
        {{ generation.error }}
      </p>
      <p v-else role="status" aria-live="polite" data-testid="room-generation-step">
        {{ state.agentTask?.status === "paused" ? state.agentTask.reason : activity }}
      </p>
      <progress
        v-if="generation?.busy && state.agentTask?.status !== 'paused'"
        aria-label="Room generation in progress"
      ></progress>
      <p class="room-generation__spend" data-testid="room-generation-spent">{{ spend }}</p>
      <div class="room-generation__actions">
        <UiButton
          v-if="waits && offers.activity"
          data-testid="room-generation-activity"
          @click="bridge.openDeveloperActivity()"
          >Open Developer activity</UiButton
        >
        <UiButton
          v-if="waits && offers.settings"
          data-testid="room-generation-settings"
          @click="openAiSettings($event, 'header')"
          >AI settings</UiButton
        >
        <UiButton
          v-if="generation?.error"
          variant="primary"
          data-testid="room-generation-retry"
          @click="retryRoomGeneration"
          >Retry</UiButton
        >
        <UiButton
          v-else-if="waits && offers.resume"
          variant="primary"
          data-testid="room-generation-continue"
          @click="continueAgent()"
          >{{ offers.resume }}</UiButton
        >
        <UiButton
          v-if="waits"
          variant="danger"
          data-testid="room-generation-discard"
          @click="stopRoomGeneration"
          >Discard</UiButton
        >
        <UiButton v-else data-testid="room-generation-stop" @click="stop">Stop</UiButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
.room-generation {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: grid;
  place-items: center;
  padding: var(--space-4);
  box-sizing: border-box;
  background: var(--scrim);
  color: var(--ink);
  overflow: auto;
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.room-generation__card {
  width: min(100%, 360px);
  box-sizing: border-box;
  padding: var(--space-5);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  background: var(--surface-overlay);
  box-shadow: var(--shadow-pop);
  text-align: center;
}
h2 {
  margin: 0;
  font: var(--weight-semibold) var(--text-lg) / var(--leading-tight) var(--font-sans);
}
p {
  margin: var(--space-3) 0;
}
progress {
  width: 100%;
  accent-color: var(--action);
}
.room-generation__spend {
  color: var(--ink-2);
  font-variant-numeric: tabular-nums;
}
.room-generation__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-3);
}
</style>
