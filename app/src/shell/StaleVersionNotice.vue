<script setup lang="ts">
/**
 * The calm notice for a part of the app that did not load (staleVersion.ts).
 * It stands in the top layer above the running screen and takes no focus.
 */
import { nextTick, useTemplateRef, watch } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiToast from "../ui/UiToast.vue";
import type { StaleVersion } from "./staleVersion.ts";

const { notice } = defineProps<{ notice: StaleVersion }>();
const layer = useTemplateRef("layer");

watch(
  () => notice.state.kind,
  async (kind) => {
    await nextTick();
    const element = layer.value;
    if (!element?.showPopover) return;
    element.togglePopover(kind !== null);
  },
);
</script>

<template>
  <div
    ref="layer"
    class="stale-version"
    popover="manual"
    role="region"
    aria-label="App update"
    @keydown.esc.stop="notice.dismiss()"
  >
    <UiToast
      v-if="notice.state.kind"
      tone="warn"
      dismissible
      data-testid="stale-version-notice"
      @dismiss="notice.dismiss()"
    >
      <span v-if="notice.state.kind === 'new-version'">A new version is ready.</span>
      <span v-else>Part of the app did not load. Check your connection, then reload.</span>
      <span v-if="notice.state.problem" data-testid="stale-version-problem">
        {{ notice.state.problem }}
      </span>
      <UiButton
        size="sm"
        data-testid="stale-version-reload"
        :disabled="notice.state.busy"
        @click="notice.reload()"
      >
        Reload
      </UiButton>
    </UiToast>
  </div>
</template>

<style scoped>
.stale-version {
  position: fixed;
  /* Under the top bar, so Back, Play and Create stay in reach. */
  inset: calc(var(--space-9) + var(--space-3)) var(--space-3) auto;
  width: fit-content;
  max-width: calc(100vw - 2 * var(--space-3));
  margin: 0 auto;
  padding: 0;
  border: 0;
  background: transparent;
  overflow: visible;
}
/* It stands over game text, so its face is solid. */
.stale-version :deep(.ui-toast) {
  background: var(--surface-2);
}
</style>
