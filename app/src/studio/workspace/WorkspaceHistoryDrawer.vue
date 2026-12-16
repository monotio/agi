<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
import type { ProjectHistoryState } from "../../../../src/authoring/projectHistoryData.ts";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import UiButton from "../../ui/UiButton.vue";
import UiIconButton from "../../ui/UiIconButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiSheet from "../../ui/UiSheet.vue";

const props = defineProps<{
  historyState: ProjectHistoryState | undefined;
  editingPaused: boolean;
  busy: boolean;
  restore: (id: string) => Promise<boolean>;
  nameVersion: (name: string, editing?: string) => Promise<boolean>;
  clearVersionName: (name: string) => Promise<boolean>;
}>();
const open = defineModel<boolean>("open", { required: true });
const versionName = ref("");
const editingName = ref<string>();
const nameInput = useTemplateRef("nameInput");
const commits = computed(() => [...(props.historyState?.commits ?? [])].reverse());
const versionNames = computed(() => {
  const names: Record<string, string[]> = {};
  for (const [name, id] of Object.entries(props.historyState?.tags ?? {}))
    (names[id] ??= []).push(name);
  return names;
});
async function startRename(name: string): Promise<void> {
  editingName.value = name;
  versionName.value = name;
  await nextTick();
  nameInput.value?.element?.scrollIntoView({ block: "nearest" });
  nameInput.value?.focus();
  nameInput.value?.select();
}
async function submitName(): Promise<void> {
  const name = versionName.value.trim();
  if (!name) return;
  if (await props.nameVersion(name, editingName.value)) {
    versionName.value = "";
    editingName.value = undefined;
  }
}
async function clearName(name: string): Promise<void> {
  if (await props.clearVersionName(name)) {
    if (editingName.value === name) {
      editingName.value = undefined;
      versionName.value = "";
    }
  }
}
</script>

<template>
  <UiSheet
    v-model:open="open"
    title="History"
    edge="right"
    class="workspace-history"
    data-testid="workspace-history"
  >
    <div id="workspace-history-errors"></div>
    <p>{{ VOCABULARY.history.help }}</p>
    <form @submit.prevent="submitName">
      <UiInput
        ref="nameInput"
        size="sm"
        v-model="versionName"
        aria-label="Version name"
        placeholder="Opening room"
      /><UiButton size="sm" type="submit" :disabled="editingPaused || busy">{{
        editingName === undefined ? "Name this version" : "Rename"
      }}</UiButton>
      <UiButton
        v-if="editingName !== undefined"
        size="sm"
        variant="ghost"
        @click="
          editingName = undefined;
          versionName = '';
        "
        >Cancel</UiButton
      >
    </form>
    <p v-if="!commits.length" class="workspace-history__empty">No saved versions yet.</p>
    <div v-for="commit in commits" :key="commit.id" class="workspace-history__row">
      <div class="workspace-history__labels">
        <div
          v-for="name in versionNames[commit.id] ?? []"
          :key="name"
          class="workspace-history__checkpoint"
        >
          <span class="workspace-history__name">{{ name }}</span>
          <div class="workspace-history__actions">
            <UiIconButton
              icon="pencil"
              size="sm"
              :disabled="editingPaused || busy"
              :label="`Rename ${name}`"
              @click="startRename(name)"
            />
            <UiIconButton
              icon="x"
              size="sm"
              :disabled="editingPaused || busy"
              :label="`Clear ${name}`"
              @click="clearName(name)"
            />
          </div>
        </div>
        <span
          class="workspace-history__label"
          :class="{ 'is-secondary': versionNames[commit.id]?.length }"
          >{{ commit.label }}</span
        >
      </div>
      <span v-if="commit.id === historyState?.cursor" class="workspace-history__current"
        >Current</span
      >
      <UiButton v-else size="sm" :disabled="editingPaused || busy" @click="props.restore(commit.id)"
        >Restore</UiButton
      >
    </div>
  </UiSheet>
</template>

<style scoped>
/* Keep the drawer's original flush edge shape over UiSheet's floating-card defaults. */
.workspace-history.ui-sheet {
  z-index: 3;
  width: 360px;
  max-width: 100%;
  padding: var(--space-5);
  border: 0;
  border-left: 1px solid var(--hairline);
  border-radius: 0;
  background: var(--surface-1);
}
.workspace-history :deep(.ui-sheet__head) {
  position: static;
  padding: 0;
  border-bottom: 0;
  background: transparent;
}
.workspace-history :deep(.ui-sheet__body) {
  display: block;
  padding: 0;
}
.workspace-history__current {
  display: inline-flex;
  align-items: center;
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--action);
  font: var(--weight-semibold) var(--text-xs) var(--font-sans);
}
.workspace-history__empty {
  color: var(--ink-3);
  font-size: var(--text-sm);
}
</style>
