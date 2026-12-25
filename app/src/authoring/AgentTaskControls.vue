<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue";
import UiButton from "../ui/UiButton.vue";
import { pauseActions, taskSpendLabel } from "../agent/agentTaskPresentation.ts";
import type { AgentRunState } from "../agent/agentRun.ts";
import { groupActivityFeed } from "./agentActivityFeed.ts";

const {
  task,
  showText = true,
  notes = [],
  detail = "",
  newGame = false,
} = defineProps<{
  task: AgentRunState | null;
  showText?: boolean;
  notes?: readonly string[];
  /** One more sentence about a paused task. */
  detail?: string;
  /** The task makes a new game, and the person sees nothing else of the app. */
  newGame?: boolean;
}>();
defineEmits<{
  stop: [];
  resume: [requestLimit?: number];
  discard: [];
  settings: [event: Event];
  activity: [];
}>();
const offers = computed(() => pauseActions(task?.pause, newGame));
const now = ref(Date.now());
let clock: ReturnType<typeof setInterval>;
onMounted(() => {
  clock = setInterval(() => {
    now.value = Date.now();
  }, 1000);
});
onUnmounted(() => clearInterval(clock));

const streamBody = useTemplateRef("streamBody");
const stickToBottom = ref(true);

function onBodyScroll(): void {
  const el = streamBody.value;
  if (!el) return;
  const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
  stickToBottom.value = distanceFromBottom <= 24;
}

function scrollBodyToBottom(): void {
  const el = streamBody.value;
  if (!el || !stickToBottom.value) return;
  el.scrollTop = el.scrollHeight;
}

function onDetailsToggle(event: Event): void {
  const details = event.target as HTMLDetailsElement | null;
  if (!details?.open) return;
  stickToBottom.value = true;
  void nextTick(scrollBodyToBottom);
}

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
const showQuiet = computed(() => quiet.value >= 15 && elapsed.value - quiet.value >= 5);
const feedItems = computed(() => groupActivityFeed(notes));

watch(
  () => [notes.length, task?.progress?.text?.length ?? 0],
  () => {
    void nextTick(scrollBodyToBottom);
  },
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
      @toggle="onDetailsToggle"
    >
      <summary class="stream-summary">
        <span
          class="stream-status"
          role="status"
          aria-live="polite"
          data-testid="agent-stream-status"
          >{{ activity }}</span
        >
        <span class="stream-time"
          >{{ elapsed }}s<span v-if="showQuiet"> · Last update {{ quiet }}s ago</span></span
        >
      </summary>
      <div
        ref="streamBody"
        class="stream-body"
        data-testid="agent-stream-body"
        @scroll.passive="onBodyScroll"
      >
        <p
          v-if="showText && task.progress?.text"
          class="stream-text"
          data-testid="agent-stream-text"
        >
          {{ task.progress.text }}
        </p>
        <div v-if="feedItems.length > 0" class="activity-feed" data-testid="agent-activity-feed">
          <p
            v-for="(item, index) in feedItems"
            :key="index"
            :class="item.kind === 'note' ? 'activity-note' : 'activity-step'"
          >
            <span>{{ item.text }}</span>
            <span v-if="item.count > 1" class="activity-count">×{{ item.count }}</span>
          </p>
        </div>
        <div v-else class="activity-feed" data-testid="agent-activity-feed" />
        <a
          class="usage-link"
          :href="task.usageUrl ?? 'https://platform.openai.com/usage'"
          target="_blank"
          rel="noopener"
          >Provider usage</a
        >
      </div>
    </details>
    <p
      v-if="task.status === 'paused'"
      class="task-reason"
      role="status"
      data-testid="agent-pause-reason"
    >
      {{ task.reason }}
    </p>
    <p v-if="task.status === 'paused' && detail" data-testid="agent-pause-detail">{{ detail }}</p>
    <div class="task-row">
      <span class="task-spent" data-testid="agent-spent">{{ taskSpendLabel(task) }}</span>
      <UiButton v-if="task.status === 'running'" data-testid="agent-stop" @click="$emit('stop')">
        Stop
      </UiButton>
      <div v-else-if="task.status === 'paused'" class="task-paused-actions">
        <UiButton variant="danger" data-testid="agent-discard" @click="$emit('discard')">
          Discard
        </UiButton>
        <UiButton
          v-if="offers.activity"
          data-testid="agent-pause-activity"
          @click="$emit('activity')"
        >
          Open Developer activity
        </UiButton>
        <UiButton
          v-if="offers.settings"
          data-testid="agent-pause-settings"
          @click="$emit('settings', $event)"
        >
          AI settings
        </UiButton>
        <UiButton
          v-if="offers.resume"
          variant="primary"
          data-testid="agent-continue"
          @click="$emit('resume')"
        >
          {{ offers.resume }}
        </UiButton>
      </div>
    </div>
  </div>
</template>

<style scoped>
.task-controls {
  box-sizing: border-box;
  width: 100%;
  flex: none;
  padding: var(--space-3) var(--space-4);
  border-top: 1px solid var(--hairline);
  background: var(--surface-2);
  color: var(--ink-2);
  font: var(--text-xs) / var(--leading) var(--font-sans);
}
.task-reason {
  color: var(--ink);
  font-size: var(--text-sm);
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
  gap: var(--space-3);
  flex-wrap: wrap;
}
.stream-progress {
  margin-bottom: var(--space-2);
}
.stream-summary {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
  cursor: pointer;
  color: var(--ink);
  font-weight: var(--weight-medium);
  list-style: none;
}
.stream-summary::-webkit-details-marker {
  display: none;
}
.stream-summary > :first-child::before {
  content: "▸ ";
  color: var(--ink-3);
}
.stream-progress[open] > .stream-summary > :first-child::before {
  content: "▾ ";
  color: var(--action);
}
.stream-status {
  min-width: 0;
  text-align: left;
}
.stream-time {
  flex: none;
  color: var(--ink-3);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.stream-body {
  margin-top: var(--space-2);
  max-height: min(36vh, 260px);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: var(--space-1);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  text-align: left;
}
.stream-text {
  margin: 0;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--ink);
}
.activity-feed {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.activity-note {
  margin: var(--space-1) 0;
  padding-left: var(--space-2);
  border-left: 2px solid var(--action-line);
  color: var(--ink);
  overflow-wrap: anywhere;
}
.activity-step {
  margin: 0;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  color: var(--ink-3);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
}
.activity-count {
  padding: 0 var(--space-1);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-pill);
  color: var(--ink-2);
  font-variant-numeric: tabular-nums;
}
.usage-link {
  align-self: flex-start;
  color: var(--action);
  text-decoration: none;
}
.usage-link:hover {
  text-decoration: underline;
}
p {
  margin: 0 0 var(--space-3);
}
</style>
