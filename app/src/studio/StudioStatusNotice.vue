<script setup lang="ts">
import UiBanner from "../ui/UiBanner.vue";
import UiButton from "../ui/UiButton.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import type { StudioNotice } from "./useStudioNotice.ts";
import type { CommitBanner, CommitRecovery } from "./useDraftCommit.ts";

/**
 * Studio's messages, in the status line where they never cover the
 * picture: a failed commit with the one recovery it allows, else the last
 * edit's notice (why it was refused, or what it did) with the step it
 * offers and its technical detail behind a disclosure that opens above the
 * line. Each has its own close button.
 */
const { banner = null, notice } = defineProps<{
  banner?: CommitBanner | null;
  notice: StudioNotice | null;
}>();
const emit = defineEmits<{
  recover: [recovery: CommitRecovery];
  /** Close the notice. */
  dismiss: [];
  /** Close the failed commit's message. */
  close: [];
}>();

const RECOVERY_LABELS: Record<CommitRecovery, string> = {
  reopen: "Reopen",
  reload: "Reload game",
  retry: "Retry",
};
</script>

<template>
  <UiBanner v-if="banner" tone="danger" class="status-notice" data-testid="studio-commit-error">
    <span class="status-notice__text">{{ banner.message }}</span>
    <template #action>
      <UiButton
        size="sm"
        :data-recovery="banner.recovery"
        data-testid="studio-recover"
        @click="emit('recover', banner.recovery)"
      >
        {{ RECOVERY_LABELS[banner.recovery] }}
      </UiButton>
      <UiIconButton
        icon="x"
        label="Close"
        size="sm"
        data-testid="studio-commit-error-close"
        @click="emit('close')"
      />
    </template>
  </UiBanner>
  <UiBanner v-else-if="notice" :tone="notice.tone" class="status-notice">
    <span class="status-notice__content">
      <span class="status-notice__text" data-testid="studio-notice">{{ notice.text }}</span>
      <details
        v-if="notice.detail"
        class="status-notice__details"
        data-testid="studio-notice-detail"
      >
        <summary>Details</summary>
        <p>{{ notice.detail }}</p>
      </details>
    </span>
    <template #action>
      <UiButton
        v-if="notice.action"
        size="sm"
        data-testid="studio-notice-action"
        @click="notice.action.run()"
        >{{ notice.action.label }}</UiButton
      >
      <UiIconButton
        icon="x"
        label="Close"
        size="sm"
        data-testid="studio-notice-close"
        @click="emit('dismiss')"
      />
    </template>
  </UiBanner>
</template>

<style scoped>
.status-notice {
  position: relative;
  flex: 0 1 auto;
  gap: var(--space-2);
  min-width: 24ch;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
  line-height: 1.2;
  white-space: normal;
}
/* A phone's status bar is one line: the notice rides above it, so the drawing keeps its size. */
@media (max-width: 600px) {
  .ui-banner.status-notice {
    position: fixed;
    right: var(--space-4);
    bottom: calc(var(--workspace-status-h, 0px) + var(--space-3));
    left: var(--space-4);
    z-index: var(--z-popover);
    background: var(--surface-2);
  }
}
.status-notice__content {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.status-notice__text {
  min-width: 0;
}
.status-notice__details {
  flex: none;
}
.status-notice__details summary {
  color: var(--ink-2);
  cursor: pointer;
}
/* Opened, the detail rises above the status line like a menu. */
.status-notice__details[open] p {
  position: absolute;
  bottom: calc(100% + var(--space-2));
  left: 0;
  z-index: var(--z-popover);
  width: min(480px, 90vw);
  margin: 0;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
  color: var(--ink-2);
  background: var(--surface-1);
  box-shadow: var(--shadow-pop);
  font-family: var(--font-mono);
  white-space: pre-line;
}
</style>
