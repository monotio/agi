<script setup lang="ts">
import { computed, ref, useId, useTemplateRef, watch } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiInput from "../ui/UiInput.vue";
import { keyEnding } from "./aiSettings.ts";

/**
 * One provider's API key. A saved key is named by its ending and never shown again: the person
 * can remove it or type another. Show works for what they typed.
 */
const {
  name,
  provider,
  saved,
  busy,
  testid = "",
} = defineProps<{
  /** What Show and Hide call the key, as in "Show image API key". */
  name: string;
  provider: string;
  saved: string;
  busy: boolean;
  /** Put before each test id. */
  testid?: string;
}>();
const emit = defineEmits<{ remove: [] }>();
const typed = defineModel<string>({ required: true });
defineOptions({ inheritAttrs: false });

const shown = ref(false);
const removed = ref(false);
const input = useTemplateRef("input");
const noteId = useId();
const placeholder = computed(() => {
  if (!saved.trim()) return undefined;
  const ending = keyEnding(saved);
  return ending ? `Saved key ends in ${ending}` : "A key is saved";
});

// The next key typed into an empty field starts hidden.
watch(typed, (key) => {
  if (!key) shown.value = false;
});
// The button that had the focus is gone, so it moves on to the place for the next key.
watch(
  () => saved,
  (key, before) => {
    removed.value = !key && !!before;
    if (removed.value) input.value?.focus();
  },
  { flush: "post" },
);
</script>

<template>
  <div class="api-key-row">
    <UiInput
      ref="input"
      v-model="typed"
      :type="shown ? 'text' : 'password'"
      :placeholder
      autocomplete="off"
      :aria-describedby="noteId"
      :data-testid="`${testid}api-key-input`"
      v-bind="$attrs"
    />
    <UiButton
      v-if="placeholder && !typed"
      size="sm"
      variant="ghost"
      :aria-label="`Remove key for ${provider}`"
      :disabled="busy"
      :data-testid="`${testid}api-key-remove`"
      @click="emit('remove')"
    >
      Remove key
    </UiButton>
    <UiButton
      v-else
      size="sm"
      variant="ghost"
      :aria-label="`${shown ? 'Hide' : 'Show'} ${name}`"
      :data-testid="`${testid}api-key-toggle`"
      @click="shown = !shown"
    >
      {{ shown ? "Hide" : "Show" }}
    </UiButton>
  </div>
  <p :id="noteId" class="privacy-note" :data-testid="`${testid}api-key-note`">
    <template v-if="removed && !typed">
      The key is removed from this browser. To turn it off everywhere, delete it at {{ provider }}.
    </template>
    <template v-else>
      Saved in this browser and sent only to {{ provider }} with each request. {{ provider }} bills
      your account for each request.
    </template>
  </p>
</template>

<style scoped>
.api-key-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.api-key-row :deep(.ui-input) {
  flex: 1;
  min-width: 0;
}
.privacy-note {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}
</style>
