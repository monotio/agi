<script setup lang="ts">
import UiButton from "../ui/UiButton.vue";
const {
  creating,
  disabled,
  stale,
  showShortcut = false,
} = defineProps<{
  creating: boolean;
  disabled: boolean;
  stale: boolean;
  showShortcut?: boolean;
}>();
defineEmits<{ apply: []; reject: []; create: [] }>();
</script>
<template>
  <div class="agent-panel__review-actions" role="group" aria-label="Review changes">
    <UiButton
      v-if="creating"
      size="sm"
      variant="primary"
      :shortcut="showShortcut && !disabled && !stale ? '⌘↵' : undefined"
      :disabled="disabled || stale"
      data-testid="agent-approve"
      @click="$emit('apply')"
      >Apply</UiButton
    >
    <UiButton v-else size="sm" variant="primary" @click="$emit('create')"
      >Continue in Create</UiButton
    >
    <UiButton
      v-if="creating"
      size="sm"
      variant="ghost"
      :disabled
      data-testid="agent-reject"
      @click="$emit('reject')"
      >Reject</UiButton
    >
  </div>
</template>
