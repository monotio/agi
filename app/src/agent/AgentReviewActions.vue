<script setup lang="ts">
import { computed } from "vue";
import UiButton from "../ui/UiButton.vue";
import { keyLabel } from "../ui/keyLabel.ts";
const {
  creating,
  disabled,
  stale,
  showShortcut = false,
  clash = [],
  heldBack = false,
} = defineProps<{
  creating: boolean;
  disabled: boolean;
  stale: boolean;
  showShortcut?: boolean;
  /** Names of the parts whose unsaved edits clash with these changes; Apply then asks first. */
  clash?: readonly string[];
  /** An automatic Apply was held back for the clash. */
  heldBack?: boolean;
}>();
defineEmits<{ apply: []; reject: []; create: []; applyAndChoose: []; cancel: [] }>();
const question = computed(() => {
  const one = clash.length === 1;
  const parts = new Intl.ListFormat("en").format(clash);
  const edits = `Your unsaved ${one ? "edit" : "edits"} to ${parts}`;
  return `${
    heldBack
      ? `These changes wait for your answer. ${edits} ${one ? "clashes" : "clash"} with them.`
      : `${edits} ${one ? "clashes" : "clash"} with these changes.`
  } Apply, then choose which ${one ? "version" : "versions"} to keep.`;
});
</script>
<template>
  <div
    v-if="creating && clash.length"
    class="agent-panel__review-actions agent-panel__review-clash"
    role="group"
    aria-label="Unsaved edits clash with these changes"
    data-testid="agent-clash"
  >
    <p role="alert">{{ question }}</p>
    <UiButton
      size="sm"
      variant="primary"
      :disabled
      :title="disabled ? 'Wait for the current action to finish.' : undefined"
      data-testid="agent-clash-apply"
      @click="$emit('applyAndChoose')"
      >Apply and choose</UiButton
    >
    <UiButton size="sm" variant="ghost" data-testid="agent-clash-cancel" @click="$emit('cancel')"
      >Cancel</UiButton
    >
  </div>
  <div v-else class="agent-panel__review-actions" role="group" aria-label="Review changes">
    <UiButton
      v-if="creating"
      size="sm"
      variant="primary"
      :shortcut="showShortcut && !disabled && !stale ? keyLabel('Mod+Enter') : undefined"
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
