<script setup lang="ts">
import EditorFrame from "./EditorFrame.vue";
import UiInput from "../../ui/UiInput.vue";
import { numberedLabel, numberedSlot } from "../../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import { computed, watch, nextTick, useTemplateRef } from "vue";
import UiButton from "../../ui/UiButton.vue";
import UiIconButton from "../../ui/UiIconButton.vue";
import ItemRoomPicker from "./ItemRoomPicker.vue";
const props = defineProps<{
  kind: "inventory";
  source: string;
  readOnly?: boolean;
  location?: { row?: number; serial: number } | undefined;
  /** Objects that lie in a room where nothing shows them. */
  unseen?: readonly { item: number }[];
}>();
const emit = defineEmits<{ edit: [source: string]; show: [item: number] }>();
const table = useTemplateRef("table");
watch(
  () => props.location,
  async (location) => {
    if (location?.row === undefined) return;
    await nextTick();
    const row = table.value?.querySelectorAll("tbody tr")[location.row];
    const field =
      row?.querySelector<HTMLInputElement>('input[type="number"]') ??
      row?.querySelector<HTMLInputElement>("input") ??
      row?.querySelector<HTMLSelectElement>("select");
    field?.focus();
    if (field instanceof HTMLInputElement) field.select();
  },
  { immediate: true },
);
const labels = useProjectLabels();
const rows = computed<readonly (readonly [string, number])[]>(() => {
  try {
    const value = JSON.parse(props.source) as unknown;
    return (value as { name: string; startingRoom: number }[]).map((item) => [
      item.name,
      item.startingRoom,
    ]);
  } catch {
    return [];
  }
});
function update(index: number, column: number, value: string): void {
  const next = rows.value.map((row) => [...row] as [string, number]);
  const row = next[index];
  if (!row) return;
  if (column === 0) row[0] = value;
  else row[1] = Number(value);
  write(next);
}
function write(next: [string, number][]): void {
  emit("edit", JSON.stringify(next.map(([name, startingRoom]) => ({ name, startingRoom }))));
}
let pendingFocusRow: number | undefined;
function focusRowInput(index: number): void {
  if (!table.value || table.value.offsetParent === null) return;
  const row = table.value.querySelectorAll("tbody tr").item(index);
  const field = row?.querySelector<HTMLInputElement>("input");
  field?.focus();
  field?.select();
}
watch(
  () => rows.value.length,
  async (length) => {
    if (pendingFocusRow === undefined || length <= pendingFocusRow) return;
    const index = pendingFocusRow;
    pendingFocusRow = undefined;
    // A new field gets its text last. Selecting waits for it, so typing replaces the name.
    await nextTick();
    focusRowInput(index);
  },
);
function add(): void {
  pendingFocusRow = rows.value.length;
  write([
    ...rows.value.map((row) => [...row] as [string, number]),
    [VOCABULARY.objectColumn.label, 0],
  ]);
}
</script>
<template>
  <EditorFrame
    data-testid="workspace-table-editor"
    :empty="rows.length ? undefined : 'No objects in the game yet.'"
  >
    <template #actions>
      <UiButton
        :disabled="readOnly"
        :title="
          readOnly ? 'Editing is paused. Download your unsaved edits, then reload.' : undefined
        "
        size="sm"
        icon="plus"
        @click="add"
        >Add object</UiButton
      >
    </template>
    <table v-if="rows.length" ref="table">
      <thead>
        <tr>
          <th>{{ VOCABULARY.objectColumn.label }}</th>
          <th class="table-slot">Slot</th>
          <th>{{ VOCABULARY.roomColumn.label }}</th>
          <th></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="(row, index) in rows" :key="index">
          <td>
            <UiInput
              size="sm"
              :readonly="readOnly"
              :aria-label="numberedLabel('inventory', index, { ...labels, name: row[0] }, 'option')"
              :model-value="row[0]"
              @change="update(index, 0, ($event.target as HTMLInputElement).value)"
            />
          </td>
          <td class="table-slot">{{ numberedSlot("inventory", index) }}</td>
          <td>
            <span class="table-room-label">{{ VOCABULARY.roomColumn.label }}</span>
            <ItemRoomPicker
              :disabled="readOnly"
              :context="labels"
              :label="`Starting room for ${numberedLabel('inventory', index, { ...labels, name: row[0] })}`"
              :value="row[1]"
              @change="update(index, 1, String($event))"
            />
            <UiButton
              v-if="!readOnly && unseen?.some(({ item }) => item === index)"
              size="sm"
              variant="ghost"
              @click="emit('show', index)"
              >Show it in the room…</UiButton
            >
          </td>
          <td class="table-remove">
            <UiIconButton
              icon="x"
              size="sm"
              :disabled="readOnly"
              :title="
                readOnly
                  ? 'Editing is paused. Download your unsaved edits, then reload.'
                  : undefined
              "
              :label="`Remove ${row[0]}`"
              @click="
                write(rows.filter((_, i) => i !== index).map((r) => [...r] as [string, number]))
              "
            />
          </td>
        </tr>
      </tbody>
    </table>
  </EditorFrame>
</template>
<style scoped>
td {
  padding-block: var(--space-2);
}
.table-slot {
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--text-xs);
  color: var(--ink-3);
}
.table-remove {
  width: 1%;
  padding-right: 0;
}
.table-room-label {
  display: none;
}
@media (max-width: 600px) {
  thead {
    display: none;
  }
  tbody,
  tr {
    display: block;
  }
  tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    padding-block: var(--space-2);
  }
  tr + tr {
    border-top: 1px solid var(--hairline);
  }
  td {
    border: 0;
    min-width: 0;
    padding: var(--space-1) var(--space-2) var(--space-1) 0;
  }
  td:first-child,
  td.table-slot {
    grid-column: 1 / -1;
  }
  td:last-child {
    align-self: end;
    padding-right: 0;
  }
  .table-room-label {
    display: block;
    font-size: var(--text-xs);
    color: var(--ink-3);
    margin-bottom: var(--space-2);
  }
}
</style>
