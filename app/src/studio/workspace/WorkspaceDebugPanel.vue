<script setup lang="ts">
import UiIcon from "../../ui/UiIcon.vue";
import UiInput from "../../ui/UiInput.vue";
import UiSwitch from "../../ui/UiSwitch.vue";
import { computed, ref } from "vue";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import type { WorkspaceDebug } from "./workspaceDebug.ts";
import type { ProjectEditDiagnostic } from "../../../../src/authoring/projectEdit.ts";
import UiButton from "../../ui/UiButton.vue";
import {
  numberedLabel,
  numberedSlot,
  documentLabel,
  numberedExpressionLabel,
} from "../../../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "../../shell/useProjectLabels.ts";
import { systemName } from "../../../../src/logic/systemNames.ts";
/** One debug view inside the frame: the workspace tab names which one. */
const props = defineProps<{
  debug?: WorkspaceDebug | undefined;
  problems: readonly ProjectEditDiagnostic[];
  view: "problems" | "variables" | "watch" | "stack" | "breakpoints";
}>();
const emit = defineEmits<{
  reveal: [logic: number, line: number];
  problem: [problem: ProjectEditDiagnostic];
}>();
const labels = useProjectLabels();
const expression = ref("");
const filter = ref("");
const slots = computed(() => {
  const debug = props.debug;
  const names: Record<string, string[]> = {};
  if (!debug) return [];
  for (const [name, binding] of Object.entries(debug.bindings.value)) {
    const key = `${binding.kind}:${binding.num}`;
    (names[key] ??= []).push(name);
  }
  return (["variable", "flag"] as const).flatMap((kind) =>
    Array.from({ length: 256 }, (_, slot) => {
      const used = debug.usedValues.value.find((row) => row.kind === kind && row.slot === slot);
      const reserved = systemName(kind, slot);
      const bindingNames = used?.names || (names[`${kind}:${slot}`] ?? []).join(", ");
      const label = numberedSlot(kind, slot);
      return {
        kind,
        slot,
        label,
        names: bindingNames,
        title: numberedLabel(kind, slot, {
          bindings: debug.bindings.value,
          name: used?.names ?? "",
        }),
        reserved,
        used: used !== undefined,
        value: debug.stopped.value?.state[kind === "variable" ? "vars" : "flags"][slot] ?? 0,
      };
    }),
  );
});
const groups = computed(() => {
  if (filter.value.trim()) {
    const query = filter.value.trim().toLowerCase();
    return [
      {
        title: "Search results",
        rows: slots.value.filter((row) =>
          `${row.label} ${row.slot} ${row.names} ${row.reserved ?? ""}`
            .toLowerCase()
            .includes(query),
        ),
      },
    ];
  }
  return [
    { title: "Used here", rows: slots.value.filter((row) => row.used) },
    {
      title: "Game",
      rows: slots.value.filter((row) => row.reserved !== undefined && !row.used),
    },
  ];
});
const allGroups = computed(() =>
  (["variable", "flag"] as const).map((kind) => ({
    title: kind === "variable" ? "All variables" : "All flags",
    rows: slots.value.filter((row) => row.kind === kind),
  })),
);
function editValue(kind: "variable" | "flag", slot: number, event: Event): void {
  const element = event.target as HTMLInputElement;
  const value = kind === "flag" ? Number(element.checked) : Number(element.value);
  void props.debug?.run(() => props.debug!.setValue(kind, slot, value));
}
</script>
<template>
  <div
    class="workspace-debug-panel"
    :data-testid="view === 'problems' ? 'workspace-problems' : 'workspace-debug-panel'"
  >
    <p v-if="debug?.state.error" role="alert">{{ debug.state.error }}</p>
    <div :aria-label="view" class="workspace-debug-content">
      <template v-if="view === 'problems'">
        <p v-if="problems.length === 0">Everything builds.</p>
        <button
          v-for="(problem, index) in problems"
          :key="index"
          type="button"
          class="workspace-debug-frame"
          @click="emit('problem', problem)"
        >
          <strong v-if="problem.document">{{ documentLabel(problem.document, labels) }}: </strong
          >{{ problem.message }}
        </button>
      </template>
      <template v-else-if="view === 'variables' && debug">
        <template v-if="debug.stopped.value">
          <label class="workspace-debug-filter"
            >Find a value
            <UiInput
              size="sm"
              v-model="filter"
              class="workspace-debug-search"
              aria-label="Find a value"
            />
          </label>
          <component
            :is="group.expand ? 'details' : 'section'"
            v-for="group in [
              ...groups.map((group) => ({ ...group, expand: false })),
              ...(filter.trim() ? [] : allGroups.map((group) => ({ ...group, expand: true }))),
            ]"
            :key="group.title"
            class="workspace-debug-group"
            :aria-label="group.title"
          >
            <summary v-if="group.expand">{{ group.title }}</summary>
            <h3 v-else>{{ group.title }}</h3>
            <p v-if="!group.rows.length">No values referenced.</p>
            <div class="workspace-debug-values">
              <label v-for="row in group.rows" :key="`${row.kind}:${row.slot}`">
                <span
                  >{{ row.title }}
                  <small v-if="row.title !== row.label">{{ row.label }}</small></span
                >
                <input
                  v-if="row.kind === 'flag'"
                  type="checkbox"
                  :aria-label="
                    numberedLabel(
                      row.kind,
                      row.slot,
                      { bindings: debug.bindings.value, name: row.names },
                      'option',
                    )
                  "
                  :checked="!!row.value"
                  :disabled="debug.state.busy"
                  @change="editValue(row.kind, row.slot, $event)"
                />
                <UiInput
                  v-else
                  size="sm"
                  type="number"
                  min="0"
                  max="255"
                  class="workspace-debug-number"
                  :aria-label="
                    numberedLabel(
                      row.kind,
                      row.slot,
                      { bindings: debug.bindings.value, name: row.names },
                      'option',
                    )
                  "
                  :model-value="row.value"
                  :disabled="row.slot === 0 || debug.state.busy"
                  :title="
                    row.slot === 0 ? 'Current room number is managed by the engine' : undefined
                  "
                  @change="editValue(row.kind, row.slot, $event)"
                />
              </label>
            </div>
          </component>
        </template>
        <p v-else>Click left of a line number to stop there, then inspect and edit values.</p>
      </template>
      <template v-else-if="view === 'watch' && debug">
        <form
          @submit.prevent="
            () => {
              const panel = debug;
              panel?.run(async () => {
                await panel.addWatch(expression);
                expression = '';
              });
            }
          "
        >
          <UiInput
            size="sm"
            v-model="expression"
            class="workspace-debug-search"
            aria-label="Watch expression"
            placeholder="v40 or a binding name"
          /><UiButton size="sm" type="submit" :disabled="debug.state.busy">Add watch</UiButton>
        </form>
        <p>{{ VOCABULARY.watch.help }}</p>
        <p v-if="!debug.stopped.value">Pause to refresh values.</p>
        <div v-for="watch in debug.state.watches" :key="watch.id" class="workspace-debug-row">
          <span>{{
            numberedExpressionLabel(watch.expression, { bindings: debug.bindings.value })
          }}</span><output>{{ watch.value }}</output
          ><UiButton
            size="sm"
            variant="ghost"
            :aria-label="`Remove watch ${watch.expression}`"
            @click="debug.removeWatch(watch.id)"
            ><UiIcon name="x" :size="16"
          /></UiButton>
        </div>
      </template>
      <template v-else-if="view === 'stack' && debug">
        <p v-if="!debug.stopped.value">
          Click left of a line number to stop there and see the calls.
        </p>
        <button
          v-for="frame in [...(debug.stopped.value?.location?.frames ?? [])].reverse()"
          :key="frame.invocationId"
          type="button"
          class="workspace-debug-frame"
          @click="emit('reveal', frame.logic, debug.framePosition(frame)?.line ?? 1)"
        >
          {{ numberedLabel("logic", frame.logic, { bindings: debug.bindings.value }, "row")
          }}<span v-if="debug.framePosition(frame)"
            >, line {{ debug.framePosition(frame)?.line }}</span
          ><span v-else>, byte {{ frame.pc }}</span>
        </button>
      </template>
      <template v-else-if="view === 'breakpoints' && debug">
        <UiSwitch
          size="sm"
          class="workspace-debug-switch"
          :model-value="debug.state.breakpointsDisabled"
          :disabled="debug.state.busy"
          @update:model-value="debug.run(() => debug!.setDisabled($event))"
          >Disable breakpoints</UiSwitch
        >
        <p v-if="debug.state.breakpoints.length">{{ VOCABULARY.breakpoint.help }}</p>
        <p v-else>Click left of a line number to stop there, or press F9.</p>
        <div v-for="point in debug.state.breakpoints" :key="point.id" class="workspace-debug-row">
          <button
            type="button"
            class="workspace-debug-link"
            @click="emit('reveal', point.logic, point.line)"
          >
            {{ numberedLabel("logic", point.logic, { bindings: debug.bindings.value }, "row") }},
            line {{ point.line }}
          </button>
          <span>{{
            debug.state.statuses.find((row) => row.id === point.id)?.binding.bound === false
              ? "Choose an executable line."
              : debug.state.epoch
                ? "Bound"
                : "Ready"
          }}</span>
          <UiButton
            size="sm"
            variant="ghost"
            :aria-label="`Remove breakpoint ${point.id}`"
            @click="
              () => {
                const panel = debug;
                panel?.run(() => panel.toggle(point.logic, point.line));
              }
            "
            ><UiIcon name="x" :size="16"
          /></UiButton>
        </div>
      </template>
    </div>
  </div>
</template>
<style scoped>
.workspace-debug-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  padding: var(--space-4) var(--space-5);
  box-sizing: border-box;
}
.workspace-debug-frame,
.workspace-debug-link {
  color: var(--ink);
  background: transparent;
  border: 0;
  padding: var(--space-2) 0;
  cursor: pointer;
  font: inherit;
  text-align: left;
}
.workspace-debug-frame:hover,
.workspace-debug-link:hover {
  color: var(--action);
}
.workspace-debug-content {
  overflow: auto;
  flex: 1;
  min-height: 0;
}
.workspace-debug-filter,
.workspace-debug-content form {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin: var(--space-2) 0;
}
.workspace-debug-switch {
  margin: var(--space-2) 0;
}
.workspace-debug-search {
  max-width: 18rem;
}
.workspace-debug-values {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: var(--space-2) var(--space-5);
}
.workspace-debug-values label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-2);
}
.workspace-debug-number {
  width: 64px;
}
small {
  font-family: var(--font-mono);
  margin-left: var(--space-2);
  color: var(--ink-3);
}
.workspace-debug-group {
  margin-bottom: var(--space-3);
}
h3,
summary {
  font-size: var(--text-sm);
  margin: var(--space-2) 0;
}
summary {
  cursor: pointer;
  color: var(--ink-3);
}
.workspace-debug-row {
  display: flex;
  gap: var(--space-4);
  align-items: center;
}
.workspace-debug-frame {
  display: block;
}
</style>
