<script setup lang="ts">
import { computed, nextTick, onWatcherCleanup, ref, shallowRef, useTemplateRef, watch } from "vue";
import ActionMenu from "../../ui/ActionMenu.vue";
import UiButton from "../../ui/UiButton.vue";
import UiInput from "../../ui/UiInput.vue";
import BindingDetails from "../../shell/BindingDetails.vue";
import type { BindingInfo } from "../../../../src/logic/projectNames.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import { numberedLabel, numberedSlot } from "../../../../src/logic/numberedLabels.ts";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import {
  renameBindingInWorkspace,
  workspaceReferenceInfo,
  workspaceGameStateInfos,
} from "../../shell/workspaceNames.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import type { EngineStateReport } from "../../../../src/runtime/engine.ts";
import {
  bindingNameError,
  FIRST_STATE_NUMBER,
  type StateBindingError,
  type StateBindingInput,
} from "./stateBindings.ts";

/** The Game state tab: the flags and variables the game named, with live values. */
const props = defineProps<{
  active?: boolean;
  snapshot: ProjectSnapshot | undefined;
  state: EngineStateReport | null;
  profile: AgiProfile;
  readOnly?: boolean;
  nameState: (input: StateBindingInput) => Promise<StateBindingError | undefined>;
}>();
const workspace = useWorkspaceEditor();
const engine = useEngineApi();
const readOnlyReason = "Editing is paused or another action is running.";
const liveState = shallowRef(props.state);
watch(
  () => props.state,
  (state) => {
    liveState.value = state;
  },
);
watch(
  () => props.active,
  (active) => {
    if (!active) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    onWatcherCleanup(() => {
      cancelled = true;
      clearTimeout(timer);
    });
    async function refresh(): Promise<void> {
      const state = await engine.readEngineState().catch(() => null);
      if (cancelled) return;
      liveState.value = state;
      // Schedule after the reply, so slow reads never overlap.
      timer = setTimeout(() => void refresh(), 250);
    }
    void refresh();
  },
  { immediate: true },
);
const root = useTemplateRef("root");
const builtin = useTemplateRef("builtin");
const selectedInfo = computed(() => {
  const request = workspace.stateLocation.value;
  if (!request || !props.snapshot) return undefined;
  const row = [...groups.value.game, ...groups.value.builtin].find(
    (row) => row.kind === request.kind && row.num === request.num && row.name === request.name,
  ) ??
    [...groups.value.game, ...groups.value.builtin].find(
      (row) => row.kind === request.kind && row.num === request.num,
    ) ?? { ...request, name: request.name || numberedSlot(request.kind, request.num), uses: [] };
  return workspaceReferenceInfo(props.snapshot, props.profile.id, row);
});
function selected(row: BindingInfo): boolean {
  return (
    selectedInfo.value?.kind === row.kind &&
    selectedInfo.value.num === row.num &&
    selectedInfo.value.name === row.name
  );
}
const groups = computed(() => {
  if (!props.snapshot) return { game: [], builtin: [] };
  try {
    return workspaceGameStateInfos(props.snapshot, props.profile.id);
  } catch {
    return { game: [], builtin: [] };
  }
});
const creatorRows = computed(() => {
  const rows = groups.value.game;
  const request = workspace.stateLocation.value;
  if (
    request &&
    ![...rows, ...groups.value.builtin].some(
      (row) => row.kind === request.kind && row.num === request.num,
    )
  )
    return [
      ...rows,
      {
        name: request.name || numberedSlot(request.kind, request.num),
        kind: request.kind,
        num: request.num,
        uses: [],
      },
    ];
  return rows;
});
const builtinRows = computed(() => groups.value.builtin);
const filter = ref("");
function matchesFilter(row: BindingInfo & { meaning?: string }): boolean {
  const query = filter.value.trim().toLowerCase();
  if (!query) return true;
  const label = numberedLabel(row.kind, row.num, { name: row.name });
  const slot = numberedSlot(row.kind, row.num);
  return `${row.name} ${label} ${slot} ${row.meaning ?? ""}`.toLowerCase().includes(query);
}
const filteredCreatorRows = computed(() => creatorRows.value.filter(matchesFilter));
const filteredBuiltinRows = computed(() => builtinRows.value.filter(matchesFilter));
watch(
  filter,
  (value) => {
    if (value.trim() && filteredBuiltinRows.value.length && builtin.value)
      builtin.value.open = true;
  },
  { flush: "post" },
);
watch(
  () => [props.active, workspace.stateLocation.value, creatorRows.value, builtinRows.value],
  async () => {
    if (!props.active || !selectedInfo.value) return;
    if (
      filter.value.trim() &&
      !filteredCreatorRows.value.some(selected) &&
      !filteredBuiltinRows.value.some(selected)
    ) {
      filter.value = "";
    }
    await nextTick();
    if (builtinRows.value.some(selected) && builtin.value) builtin.value.open = true;
    const entry = root.value?.querySelector<HTMLElement>('[aria-current="true"]');
    entry?.scrollIntoView({ block: "start" });
    entry?.focus({ preventScroll: true });
  },
  { immediate: true },
);
function value(row: { kind: string; num: number }): string {
  const state = liveState.value;
  if (!state) return "—";
  return String(row.kind === "flag" ? (state.flags[row.num] ? 1 : 0) : (state.vars[row.num] ?? 0));
}
const addingKind = shallowRef<"flag" | "variable">();
const addNum = ref<number | string>(0);
const addName = ref("");
const addError = ref("");
const addBusy = ref(false);
const addNameInput = useTemplateRef("addNameInput");
const addNumInput = useTemplateRef("addNumInput");
function nextFree(kind: "flag" | "variable"): number {
  const used = new Set(
    [...groups.value.game, ...groups.value.builtin]
      .filter((row) => row.kind === kind)
      .map((row) => row.num),
  );
  let num: number = FIRST_STATE_NUMBER[kind];
  while (used.has(num) && num < 255) num++;
  return num;
}
async function openAdd(kind: "flag" | "variable"): Promise<void> {
  addingKind.value = kind;
  addNum.value = nextFree(kind);
  addName.value = "";
  addError.value = "";
  await nextTick();
  addNameInput.value?.focus();
}
async function submitAdd(): Promise<void> {
  const kind = addingKind.value;
  if (!kind || props.readOnly || addBusy.value) return;
  addBusy.value = true;
  const error = await props.nameState({ kind, num: addNum.value, name: addName.value });
  addBusy.value = false;
  if (error) {
    addError.value = error.message;
    await nextTick();
    (error.field === "number" ? addNumInput.value : addNameInput.value)?.focus();
  } else {
    addingKind.value = undefined;
  }
}
const renaming = ref<{
  kind: "flag" | "variable";
  num: number;
  name: string;
  value: string;
  error: string;
  busy: boolean;
}>();
const renameInput = useTemplateRef("renameInput");
const bindingNames = computed(() => {
  const content = props.snapshot?.read("bindings")?.content;
  if (typeof content !== "string") return new Set<string>();
  try {
    return new Set(Object.keys(readBindingsDocument(content)));
  } catch {
    return new Set<string>();
  }
});
function renamingRow(row: BindingInfo): boolean {
  return (
    renaming.value?.kind === row.kind &&
    renaming.value.num === row.num &&
    renaming.value.name === row.name
  );
}
async function startRename(row: BindingInfo): Promise<void> {
  if (props.readOnly) return;
  renaming.value = {
    kind: row.kind as "flag" | "variable",
    num: row.num,
    name: row.name,
    value: row.name,
    error: "",
    busy: false,
  };
  await nextTick();
  const input = Array.isArray(renameInput.value) ? renameInput.value[0] : renameInput.value;
  input?.focus();
  input?.select();
}
function cancelRename(): void {
  renaming.value = undefined;
}
async function commitRename(): Promise<void> {
  const current = renaming.value;
  if (!current || current.busy) return;
  const next = current.value.trim();
  if (!next || next === current.name) {
    cancelRename();
    return;
  }
  const invalidName = bindingNameError(next);
  if (invalidName) {
    current.error = invalidName;
    return;
  }
  if (bindingNames.value.has(next)) {
    current.error = "That name is taken. Choose another.";
    return;
  }
  current.busy = true;
  current.error = "";
  try {
    await renameBindingInWorkspace(engine, workspace.flush.value, current.name, next);
    if (renaming.value === current) renaming.value = undefined;
  } catch (cause) {
    current.error = cause instanceof Error ? cause.message : String(cause);
  } finally {
    current.busy = false;
  }
}
function blurRename(): void {
  if (!renaming.value || renaming.value.busy) return;
  if (renaming.value.value.trim() === renaming.value.name) cancelRename();
  else void commitRename();
}
</script>

<template>
  <div ref="root" class="workspace-state" data-testid="workspace-state">
    <p class="sr-only" role="status" aria-live="polite">
      {{
        selectedInfo
          ? `${numberedLabel(selectedInfo.kind, selectedInfo.num, { name: selectedInfo.name })} selected`
          : ""
      }}
    </p>
    <div class="workspace-state__actions">
      <template v-if="addingKind === undefined">
        <UiButton
          size="sm"
          data-testid="state-add-flag"
          :disabled="readOnly"
          :title="readOnly ? readOnlyReason : undefined"
          @click="openAdd('flag')"
          >Add flag</UiButton
        >
        <UiButton
          size="sm"
          variant="ghost"
          data-testid="state-add-variable"
          :disabled="readOnly"
          :title="readOnly ? readOnlyReason : undefined"
          @click="openAdd('variable')"
          >Add variable</UiButton
        >
        <UiInput
          size="sm"
          v-model="filter"
          class="workspace-state__filter"
          aria-label="Filter game state"
          placeholder="Filter flags and variables"
        />
      </template>
      <form
        v-else
        class="workspace-state__add"
        data-testid="state-add-form"
        novalidate
        @submit.prevent="submitAdd"
        @keydown.esc.stop.prevent="!addBusy && (addingKind = undefined)"
      >
        <strong>Add {{ addingKind }}</strong>
        <label
          >Number<UiInput
            ref="addNumInput"
            size="sm"
            v-model.number="addNum"
            type="number"
            :min="FIRST_STATE_NUMBER[addingKind]"
            max="255"
            data-testid="state-add-num"
            :disabled="readOnly || addBusy"
        /></label>
        <label
          >Name<UiInput
            ref="addNameInput"
            size="sm"
            v-model="addName"
            data-testid="state-add-name"
            placeholder="name_it_like_this"
            :disabled="readOnly || addBusy"
        /></label>
        <p v-if="addError" role="alert">{{ addError }}</p>
        <div>
          <UiButton
            size="sm"
            type="submit"
            :disabled="readOnly || addBusy"
            :title="readOnly ? readOnlyReason : undefined"
            >Add {{ addingKind }}</UiButton
          >
          <UiButton
            size="sm"
            variant="ghost"
            :disabled="addBusy"
            :title="addBusy ? 'Adding the name…' : undefined"
            @click="addingKind = undefined"
            >Cancel</UiButton
          >
        </div>
      </form>
    </div>
    <table v-if="filteredCreatorRows.length">
      <thead>
        <tr>
          <th>Name</th>
          <th>Slot</th>
          <th>Value</th>
          <th><span class="workspace-state__kind">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        <template v-for="row in filteredCreatorRows" :key="row.name">
          <tr
            :data-testid="`state-${row.kind}-${row.num}`"
            tabindex="-1"
            :aria-current="selected(row) ? 'true' : undefined"
            :aria-label="`${numberedLabel(row.kind, row.num, { name: row.name })} · ${numberedSlot(row.kind, row.num)} · ${value(row)}`"
            :class="{ 'workspace-state__selected': selected(row) }"
          >
            <td>
              <UiInput
                v-if="renamingRow(row)"
                ref="renameInput"
                size="sm"
                v-model="renaming!.value"
                class="workspace-state__rename"
                :aria-label="`New name for ${row.name}`"
                :aria-invalid="renaming?.error ? 'true' : undefined"
                maxlength="64"
                :readonly="renaming?.busy"
                @keydown.enter.prevent.stop="commitRename"
                @keydown.esc.stop.prevent="cancelRename"
                @blur="blurRename"
              />
              <button
                v-else
                type="button"
                class="workspace-state__name"
                @click="workspace.findReferences(row)"
                @dblclick.stop.prevent="startRename(row)"
              >
                {{ numberedLabel(row.kind, row.num, { name: row.name }) }}
              </button>
              <p v-if="renamingRow(row) && renaming?.error" role="alert">{{ renaming.error }}</p>
            </td>
            <td>
              {{ numberedSlot(row.kind, row.num) }}
            </td>
            <td class="workspace-state__value">{{ value(row) }}</td>
            <td>
              <ActionMenu :label="`Actions for ${row.name}`" icon-only icon="ellipsis" size="sm">
                <button type="button" role="menuitem" @click="workspace.findReferences(row)">
                  Find references
                </button>
                <button
                  type="button"
                  role="menuitem"
                  :disabled="readOnly"
                  :title="readOnly ? readOnlyReason : undefined"
                  :aria-label="`Rename ${row.name}`"
                  @click="startRename(row)"
                >
                  Rename
                </button>
              </ActionMenu>
            </td>
          </tr>
          <tr v-if="selected(row)" class="workspace-state__references">
            <td colspan="4" :data-testid="`state-uses-${row.kind}-${row.num}`">
              <BindingDetails
                :info="selectedInfo!"
                @close="workspace.stateLocation.value = undefined"
                @renamed="workspace.findReferences($event)"
              />
            </td>
          </tr>
        </template>
      </tbody>
    </table>
    <p v-if="!creatorRows.length" class="workspace-state__empty">No flags or variables yet.</p>
    <p
      v-else-if="filter.trim() && !filteredCreatorRows.length && !filteredBuiltinRows.length"
      class="workspace-state__empty"
    >
      No matching flags or variables.
    </p>
    <details
      ref="builtin"
      v-if="filteredBuiltinRows.length"
      class="workspace-state__builtin"
      data-testid="state-builtin"
    >
      <summary>Built-in</summary>
      <table>
        <tbody>
          <template v-for="row in filteredBuiltinRows" :key="row.name">
            <tr
              :data-testid="`state-${row.kind}-${row.num}`"
              tabindex="-1"
              :aria-current="selected(row) ? 'true' : undefined"
              :aria-label="`${numberedLabel(row.kind, row.num, { name: row.name })} · ${numberedSlot(row.kind, row.num)} · ${value(row)}`"
              :class="{ 'workspace-state__selected': selected(row) }"
            >
              <td>
                <UiInput
                  v-if="renamingRow(row)"
                  ref="renameInput"
                  size="sm"
                  v-model="renaming!.value"
                  class="workspace-state__rename"
                  :aria-label="`New name for ${row.name}`"
                  :aria-invalid="renaming?.error ? 'true' : undefined"
                  maxlength="64"
                  :readonly="renaming?.busy"
                  @keydown.enter.prevent.stop="commitRename"
                  @keydown.esc.stop.prevent="cancelRename"
                  @blur="blurRename"
                />
                <button
                  v-else
                  type="button"
                  class="workspace-state__name"
                  @click="workspace.findReferences(row)"
                  @dblclick.stop.prevent="startRename(row)"
                >
                  {{ numberedLabel(row.kind, row.num, { name: row.name }) }}
                </button>
                <p v-if="renamingRow(row) && renaming?.error" role="alert">{{ renaming.error }}</p>
                <small class="workspace-state__meaning">{{ row.meaning }}</small>
                <small v-if="row.usage" class="workspace-state__usage">Used: {{ row.usage }}</small>
              </td>
              <td>
                {{ numberedSlot(row.kind, row.num) }}
              </td>
              <td class="workspace-state__value">{{ value(row) }}</td>
              <td>
                <ActionMenu :label="`Actions for ${row.name}`" icon-only icon="ellipsis" size="sm">
                  <button type="button" role="menuitem" @click="workspace.findReferences(row)">
                    Find references
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    :disabled="readOnly"
                    :title="readOnly ? readOnlyReason : undefined"
                    :aria-label="`Rename ${row.name}`"
                    @click="startRename(row)"
                  >
                    Rename
                  </button>
                </ActionMenu>
              </td>
            </tr>
            <tr v-if="selected(row)" class="workspace-state__references">
              <td colspan="4" :data-testid="`state-uses-${row.kind}-${row.num}`">
                <BindingDetails
                  :info="selectedInfo!"
                  @close="workspace.stateLocation.value = undefined"
                  @renamed="workspace.findReferences($event)"
                />
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </details>
    <p v-if="!liveState" class="workspace-state__note">Values show while the game runs.</p>
  </div>
</template>

<style scoped>
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
.workspace-state__selected {
  background: var(--surface-2);
  outline: 2px solid var(--action);
  outline-offset: -2px;
}
.workspace-state__name {
  color: var(--ink);
  font: inherit;
  text-align: left;
  background: transparent;
  border: 0;
  cursor: pointer;
  padding: var(--space-1) 0;
}
.workspace-state__rename {
  max-width: 16rem;
}
.workspace-state__references td [role="alert"],
.workspace-state td [role="alert"] {
  color: var(--danger);
  margin: var(--space-1) 0 0;
}
.workspace-state__references td {
  padding: var(--space-2) 0;
}
.workspace-state__references :deep(.binding-details) {
  max-height: none;
}

.workspace-state {
  overflow: auto;
  padding: var(--space-4) var(--space-5);
  font-size: var(--text-sm);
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
.workspace-state__meaning,
.workspace-state__usage {
  display: block;
  color: var(--ink-3);
  font-size: var(--text-2xs);
}
.workspace-state__kind {
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.workspace-state__value {
  font-family: var(--font-mono);
}
.workspace-state__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin-bottom: var(--space-3);
}
.workspace-state__filter {
  flex: 1 1 12rem;
  max-width: 18rem;
  margin-left: auto;
}
.workspace-state__add {
  display: grid;
  gap: var(--space-2);
  max-width: 320px;
}
.workspace-state__add label {
  display: grid;
  gap: var(--space-1);
  color: var(--ink-2);
}
.workspace-state__add [role="alert"] {
  color: var(--danger);
  margin: 0;
}
.workspace-state__add div {
  display: flex;
  gap: var(--space-2);
}
.workspace-state__empty,
.workspace-state__note {
  color: var(--ink-3);
}
.workspace-state__builtin {
  margin-top: var(--space-4);
}
.workspace-state__builtin > summary {
  cursor: pointer;
  color: var(--ink-3);
  font: var(--weight-semibold) var(--text-xs) / var(--leading) var(--font-sans);
  letter-spacing: var(--tracking-caps);
  margin-bottom: var(--space-2);
}
</style>
