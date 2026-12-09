<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import UiButton from "../ui/UiButton.vue";
import { taskSpendLabel } from "../agent/agentTaskPresentation.ts";
import type { AgentRunState } from "../agent/agentRun.ts";
const {
  task,
  showText = true,
  notes = [],
} = defineProps<{ task: AgentRunState | null; showText?: boolean; notes?: readonly string[] }>();
defineEmits<{ stop: []; resume: [requestLimit?: number]; discard: [] }>();
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval>;
onMounted(() => {
  clock = setInterval(() => {
    now.value = Date.now();
  }, 1000);
});
onUnmounted(() => clearInterval(clock));
const TOOL_SUBJECTS: Record<string, string> = {
  write_picture: "pictures",
  generate_picture_art: "generated picture art",
  write_view: "views",
  generate_view_art: "generated view art",
  write_logic: "room behavior",
  write_words: "WORDS",
  write_objects: "inventory",
  write_sound: "sound",
  write_music: "music",
  read_room: "a room inspection",
  playtest_room: "a playtest",
};
const activity = computed(() => {
  const progress = task?.progress;
  if (progress?.phase === "tool")
    return `Preparing ${TOOL_SUBJECTS[progress.tool ?? ""] ?? "a tool call"}…`;
  if (progress?.phase === "text") return "Writing…";
  if (progress?.phase === "thinking") return "Thinking…";
  return "Waiting for the model…";
});
const elapsed = computed(() =>
  Math.max(0, Math.floor((now.value - (task?.progress?.startedAt ?? now.value)) / 1000)),
);
const quiet = computed(() =>
  Math.max(0, Math.floor((now.value - (task?.progress?.lastEventAt ?? now.value)) / 1000)),
);
</script>

<template>
  <div
    v-if="task && (task.status !== 'idle' || task.requests > 0)"
    class="task-controls"
    data-testid="agent-task-controls"
  >
    <details
      v-if="task.status === 'running'"
      class="stream-progress"
      data-testid="agent-stream-progress"
    >
      <summary role="status" aria-live="polite" data-testid="agent-stream-status">
        {{ activity }}
      </summary>
      <span class="stream-time"
        >{{ elapsed }}s<span v-if="quiet >= 15"> · Last update {{ quiet }}s ago</span></span
      >
      <p v-if="showText && task.progress?.text" class="stream-text" data-testid="agent-stream-text">
        {{ task.progress.text }}
      </p>
      <div data-testid="agent-activity-feed">
        <p v-for="(note, index) in notes" :key="index">{{ note }}</p>
      </div>
      <a :href="task.usageUrl ?? 'https://platform.openai.com/usage'" target="_blank" rel="noopener"
        >Provider usage</a
      >
    </details>
    <div class="task-row">
      <span class="task-spent" data-testid="agent-spent">{{ taskSpendLabel(task) }}</span>
      <UiButton v-if="task.status === 'running'" data-testid="agent-stop" @click="$emit('stop')">
        Stop
      </UiButton>
      <UiButton
        v-else-if="task.status === 'paused'"
        variant="primary"
        data-testid="agent-continue"
        @click="$emit('resume')"
      >
        Continue
      </UiButton>
    </div>
    <template v-if="task.status === 'paused'">
      <p role="status" data-testid="agent-pause-reason">{{ task.reason }}</p>
      <div class="task-paused-actions">
        <UiButton size="sm" data-testid="agent-paused-stop" @click="$emit('stop')">Stop</UiButton>
        <UiButton size="sm" variant="danger" data-testid="agent-discard" @click="$emit('discard')">
          Discard this attempt
        </UiButton>
      </div>
    </template>
  </div>
</template>

<style scoped>
.task-controls {
  padding: var(--space-3) var(--space-4);
  border-top: 1px solid var(--hairline);
  background: var(--surface-2);
  color: var(--ink-2);
  font: var(--text-xs) / var(--leading) var(--font-sans);
}
.task-paused-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
}
.task-spent,
.task-row {
  font-variant-numeric: tabular-nums;
}
.task-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.task-row a {
  color: var(--action);
}
.stream-progress {
  margin-bottom: 10px;
}
.stream-time {
  color: var(--ink-3);
  font-variant-numeric: tabular-nums;
}
.stream-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 180px;
  overflow-y: auto;
  text-align: left;
}
p {
  margin: 8px 0;
}
</style>
