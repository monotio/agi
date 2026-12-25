<script setup lang="ts">
import { computed } from "vue";
import type { ProjectId } from "../../../src/gameIdentity.ts";
import UiButton from "../ui/UiButton.vue";
import {
  openReferenceUpload,
  pendingReferences,
  removePendingReference,
} from "./referenceUploadState.ts";
const props = defineProps<{
  busy: boolean;
  project: ProjectId | undefined;
  room: number;
  allowAttach: boolean;
}>();
const references = computed(() =>
  pendingReferences.filter((reference) => reference.project === props.project),
);
</script>

<template>
  <div
    v-if="allowAttach || references.length"
    class="agent-pending-references"
    aria-label="References for next message"
  >
    <UiButton
      v-if="allowAttach"
      icon="image"
      data-testid="agent-attach-reference"
      title="Attach reference art for the agent: a room picture or a sheet of cels"
      :disabled="busy"
      @click="openReferenceUpload(room || undefined)"
    >
      Attach art
    </UiButton>
    <div
      v-if="references.length"
      class="agent-pending-selection"
      data-testid="agent-pending-references"
    >
      <span>Next message:</span>
      <UiButton
        v-for="reference in references"
        :key="reference.id"
        trailing-icon="x"
        :aria-label="`Remove ${reference.label} from next message`"
        :disabled="busy"
        @click="removePendingReference(reference.id)"
      >
        {{ reference.label }}
      </UiButton>
    </div>
  </div>
</template>

<style scoped>
.agent-pending-references,
.agent-pending-selection {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.35rem;
  margin-block: 0.5rem;
  max-height: 8rem;
  overflow-y: auto;
}
.agent-pending-references button {
  max-width: 100%;
  overflow-wrap: anywhere;
  white-space: normal;
}
</style>
