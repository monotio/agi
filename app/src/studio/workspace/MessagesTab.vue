<script setup lang="ts">
import { numberedLabel } from "../../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { computed, ref } from "vue";
import { parseLogicResource } from "../../../../src/logic/resource.ts";
import type { openContainer } from "../../../../src/container/container.ts";
import EditorFrame from "./EditorFrame.vue";

/** The Messages tab: every message string the game's LOGICs carry. */
const props = defineProps<{
  container: ReturnType<typeof openContainer> | undefined;
  keys: readonly string[];
}>();
const labels = useProjectLabels();
const workspace = useWorkspaceEditor();
const filter = ref("");

const rows = computed(() =>
  props.keys
    .filter((key) => key.startsWith("logic:"))
    .flatMap((key) => {
      const logic = Number(key.slice(6));
      const payload = props.container?.getResource("logic", logic);
      if (!payload) return [];
      try {
        return parseLogicResource(payload).messages.flatMap((text, index) =>
          text === null ? [] : [{ logic, slot: index + 1, text }],
        );
      } catch {
        return [];
      }
    }),
);
const filteredRows = computed(() => {
  const query = filter.value.trim().toLowerCase();
  if (!query) return rows.value;
  return rows.value.filter((row) => {
    const logicLabel = numberedLabel("logic", row.logic, labels.value, "row");
    const messageLabel = numberedLabel(
      "message",
      row.slot,
      { ...labels.value, logic: row.logic },
      "option",
    );
    return `${logicLabel} ${messageLabel} ${row.text}`.toLowerCase().includes(query);
  });
});
</script>

<template>
  <EditorFrame
    v-model:filter="filter"
    data-testid="workspace-messages"
    :filter-label="rows.length ? 'Filter messages' : undefined"
    :empty="
      filteredRows.length
        ? undefined
        : rows.length
          ? 'No matching messages.'
          : 'No messages in the game yet.'
    "
  >
    <table v-if="filteredRows.length">
      <thead>
        <tr>
          <th>Logic</th>
          <th>Message</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in filteredRows" :key="`${row.logic}:${row.slot}`">
          <td class="workspace-messages__logic">
            <button
              type="button"
              class="workspace-messages__link"
              @click="workspace.open(`logic:${row.logic}`)"
            >
              {{ numberedLabel("logic", row.logic, labels, "row") }} ·
              {{ numberedLabel("message", row.slot, { ...labels, logic: row.logic }, "option") }}
            </button>
          </td>
          <td>{{ row.text }}</td>
        </tr>
      </tbody>
    </table>
  </EditorFrame>
</template>

<style scoped>
.workspace-messages__logic {
  white-space: nowrap;
}
.workspace-messages__link {
  border: 0;
  background: transparent;
  padding: 0;
  font: inherit;
  color: var(--ink-2);
  cursor: pointer;
  text-align: left;
}
.workspace-messages__link:hover {
  color: var(--action);
  text-decoration: underline;
}
</style>
