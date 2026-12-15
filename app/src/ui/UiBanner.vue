<script setup lang="ts">
import { computed } from "vue";
import UiIcon from "./UiIcon.vue";
import type { IconName } from "./icons.ts";

/**
 * An in-page notice with one tone, an optional tone icon and an optional
 * action. Danger and warn announce as alerts; info and ok announce as status.
 * Pass `null` as the icon when the notice needs text alone.
 */
const { tone = "info", icon = undefined } = defineProps<{
  tone?: "info" | "ok" | "warn" | "danger";
  icon?: IconName | null | undefined;
}>();

const TONE_ICONS: Record<"info" | "ok" | "warn" | "danger", IconName> = {
  info: "info",
  ok: "circle-check",
  warn: "warning",
  danger: "warning",
};

const iconName = computed(() => (icon === null ? undefined : (icon ?? TONE_ICONS[tone])));
const role = computed(() => (tone === "danger" || tone === "warn" ? "alert" : "status"));
</script>

<template>
  <div class="ui-banner" :class="[`ui-banner--${tone}`]" :role>
    <UiIcon v-if="iconName" class="ui-banner__icon" :name="iconName" :size="16" />
    <div class="ui-banner__body"><slot /></div>
    <div v-if="$slots['action']" class="ui-banner__action"><slot name="action" /></div>
  </div>
</template>

<style scoped>
.ui-banner {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  box-sizing: border-box;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-2);
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.ui-banner--info {
  border-color: var(--action-line);
  background: var(--action-soft);
}
.ui-banner--ok {
  border-color: var(--ok-line);
  background: var(--ok-soft);
}
.ui-banner--warn {
  border-color: var(--warn-line);
  background: var(--warn-soft);
}
.ui-banner--danger {
  border-color: var(--danger-line);
  background: var(--danger-soft);
}
.ui-banner__icon {
  flex: none;
  margin-top: var(--space-0);
}
.ui-banner--info .ui-banner__icon {
  color: var(--action);
}
.ui-banner--ok .ui-banner__icon {
  color: var(--ok);
}
.ui-banner--warn .ui-banner__icon {
  color: var(--warn);
}
.ui-banner--danger .ui-banner__icon {
  color: var(--danger);
}
.ui-banner__body {
  flex: 1;
  min-width: 0;
}
.ui-banner__action {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}
</style>
