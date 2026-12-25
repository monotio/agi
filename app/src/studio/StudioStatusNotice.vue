<script setup lang="ts">
import { ref, watch } from "vue";
import UiBanner from "../ui/UiBanner.vue";
import UiButton from "../ui/UiButton.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import type { StudioNotice } from "./useStudioNotice.ts";

/**
 * Studio's messages, in the status line where they never cover the picture:
 * the last edit's notice (why it was refused, or what it did) with the step
 * it offers and its technical detail behind a disclosure that opens above
 * the line. The line keeps its height whatever a message says, so the
 * drawing above it never moves: a long message grows upwards over the row
 * above. On a phone that row has buttons, so the message keeps to its two
 * lines and shows the rest, and its detail, when it is tapped.
 */
const { notice } = defineProps<{ notice: StudioNotice }>();
const emit = defineEmits<{ dismiss: [] }>();
const open = ref(false);
watch(
  () => notice,
  () => (open.value = false),
);
</script>

<template>
  <div class="status-notice-slot">
    <UiBanner :tone="notice.tone" class="status-notice" :class="{ 'is-open': open }">
      <span class="status-notice__content" @click="open = true">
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
  </div>
</template>

<style scoped>
.status-notice-slot {
  position: relative;
  flex: 1000 1 0;
  align-self: stretch;
  min-width: 0;
}
.ui-banner.status-notice {
  position: absolute;
  bottom: 0;
  left: 0;
  z-index: var(--z-popover);
  align-items: center;
  gap: var(--space-2);
  max-width: 100%;
  padding: 0 var(--space-2);
  background: var(--surface-2);
  font-size: var(--text-xs);
  line-height: 1.2;
  white-space: normal;
}
/* The status line trims its text; a message in it may rise above the line. */
:global(
  :is(
    .workspace-status,
    .workspace-status__left,
    #workspace-status-left .studio__status,
    #workspace-status-left .view-studio__status
  ):has(.status-notice)
) {
  overflow: visible;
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
@media (max-width: 600px), (max-width: 959px) and (max-height: 440px) {
  .status-notice :deep(.ui-btn),
  .status-notice :deep(.ui-icon-btn) {
    min-height: var(--control-h-xs);
    padding-inline: var(--space-2);
  }
}
@media (max-width: 600px) {
  /* The line's own words make room. */
  :global(.workspace-status:has(.status-notice) > .workspace-status__right),
  :global(.workspace-status:has(.status-notice) [data-role="status"]) {
    display: none;
  }
  .ui-banner.status-notice {
    padding-right: 0;
    font-size: var(--text-2xs);
    line-height: 12px;
  }
  .status-notice.is-open {
    width: calc(100vw - 2 * var(--space-4));
    max-width: none;
  }
  .status-notice__details[open] p {
    right: 0;
    width: auto;
  }
  .status-notice :deep(.ui-banner__icon),
  .status-notice:not(.is-open) .status-notice__details {
    display: none;
  }
  .status-notice:not(.is-open) .status-notice__text {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
  }
}
</style>
