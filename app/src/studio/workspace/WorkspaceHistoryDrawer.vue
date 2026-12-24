<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from "vue";
import type { ProjectHistoryState } from "../../../../src/authoring/projectHistoryData.ts";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import UiButton from "../../ui/UiButton.vue";
import UiIconButton from "../../ui/UiIconButton.vue";
import UiInput from "../../ui/UiInput.vue";
import UiSheet from "../../ui/UiSheet.vue";
import { formatRelativeTime } from "../../home/relativeTime.ts";
import { useNow } from "../../home/useNow.ts";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { historyVersions } from "./historyVersions.ts";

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
const now = useNow();
const labels = useProjectLabels();
const versions = computed(() => historyVersions(props.historyState?.commits ?? [], labels.value));
/** A version made before times were kept shows none. */
function detail({ parts, time }: { parts: string; time: number }): string {
  return [parts, time && formatRelativeTime(time, now.value)].filter(Boolean).join(" · ");
}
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
    class="workspace-drawer workspace-history"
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
    <p v-if="!versions.length" class="workspace-history__empty">No saved versions yet.</p>
    <div v-for="version in versions" :key="version.id" class="workspace-history__row">
      <div class="workspace-history__labels">
        <div
          v-for="name in versionNames[version.id] ?? []"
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
          :class="{ 'is-secondary': versionNames[version.id]?.length }"
          >{{ version.title }}</span
        >
        <div v-if="detail(version)" class="workspace-history__detail">{{ detail(version) }}</div>
      </div>
      <span v-if="version.id === historyState?.cursor" class="workspace-history__current"
        >Current</span
      >
      <UiButton
        v-else
        size="sm"
        :disabled="editingPaused || busy"
        @click="props.restore(version.id)"
        >Restore</UiButton
      >
    </div>
  </UiSheet>
</template>

<style scoped>
.workspace-history :deep(.ui-sheet__body) {
  display: block;
  padding-top: 0;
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
.workspace-history__detail {
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.workspace-history__empty {
  color: var(--ink-3);
  font-size: var(--text-sm);
}
</style>
