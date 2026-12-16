<script setup lang="ts">
import { numberedLabel } from "../../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { computed, ref } from "vue";
import { parseLogicResource } from "../../../../src/logic/resource.ts";
import type { openContainer } from "../../../../src/container/container.ts";
import UiInput from "../../ui/UiInput.vue";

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
  <div class="workspace-messages" data-testid="workspace-messages">
    <div v-if="rows.length" class="workspace-messages__bar">
      <UiInput
        size="sm"
        v-model="filter"
        aria-label="Filter messages"
        placeholder="Filter messages"
      />
    </div>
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
    <p v-else-if="rows.length" class="workspace-messages__empty">No matching messages.</p>
    <p v-else class="workspace-messages__empty">No messages in the game yet.</p>
  </div>
</template>

<style scoped>
.workspace-messages {
  overflow: auto;
  padding: var(--space-4) var(--space-5);
  font-size: var(--text-sm);
}
.workspace-messages__bar {
  max-width: 24rem;
  margin-bottom: var(--space-3);
}
table {
  width: 100%;
  border-collapse: collapse;
}
th {
  text-align: left;
  font: var(--weight-semibold) var(--text-xs) / var(--leading) var(--font-sans);
  color: var(--ink-3);
  letter-spacing: var(--tracking-caps);
}
td,
th {
  padding: var(--space-1) var(--space-3) var(--space-1) 0;
  border-bottom: 1px solid var(--hairline);
}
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
.workspace-messages__empty {
  color: var(--ink-3);
}
</style>
