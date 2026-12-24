<script setup lang="ts">
import { computed, nextTick, useTemplateRef, watch } from "vue";
import EditorFrame from "./EditorFrame.vue";
import ReferenceUses from "../../shell/ReferenceUses.vue";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { workspaceReferenceInfo } from "../../shell/workspaceNames.ts";
import { numberedLabel } from "../../../../src/logic/numberedLabels.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type { ProfileId } from "../../../../src/runtime/profile.ts";
const { active, snapshot, profileId } = defineProps<{
  active: boolean;
  snapshot: ProjectSnapshot | undefined;
  profileId: ProfileId;
}>();
const workspace = useWorkspaceEditor();
const root = useTemplateRef("root");
const info = computed(() => {
  const request = workspace.references.value;
  return request && snapshot && request.kind !== "symbol"
    ? workspaceReferenceInfo(snapshot, profileId, request)
    : request;
});
watch(
  () => [active, workspace.references.value],
  async () => {
    if (!active) return;
    await nextTick();
    (root.value?.$el as HTMLElement | undefined)?.focus();
  },
  { immediate: true },
);
</script>
<template>
  <EditorFrame
    ref="root"
    role="region"
    tabindex="-1"
    aria-label="References"
    data-testid="workspace-references"
    :empty="
      info
        ? undefined
        : 'Choose Find references on a part, flag, variable or name in LOGIC to list its uses here.'
    "
  >
    <template v-if="info">
      <p role="status">{{ numberedLabel(info.kind, info.num, { name: info.name }) }}</p>
      <ReferenceUses :uses="info.uses" />
    </template>
  </EditorFrame>
</template>
<style scoped>
p {
  margin: 0;
  color: var(--ink-2);
  font-size: var(--text-xs);
}
</style>
