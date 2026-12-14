<script setup lang="ts">
import { computed, ref, useId } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiSelect from "../ui/UiSelect.vue";
import type { ProfileId } from "../../../src/runtime/profile.ts";
import {
  PROFILE_GROUPS,
  formatProfileResolution,
  type ProfileChoiceState,
  type ProfileOptionGroup,
} from "../library/profileChoice.ts";

/**
 * The standard modal dialog: focus moves inside, Escape closes it, and the
 * page behind stays inert until the player saves or keeps the current profile.
 */
const { choice } = defineProps<{ choice: ProfileChoiceState }>();
const emit = defineEmits<{
  save: [profile: ProfileId | undefined];
  close: [];
}>();

const open = ref(true);
const formId = useId();
// "" is Automatic. Import preselects the detected profile, which automatic also runs.
const selected = ref<string>(
  choice.override ?? (choice.mode === "import" ? (choice.detected ?? "") : ""),
);
let settled = false;

const title = computed(
  () =>
    `${choice.mode === "import" ? "Choose an interpreter for" : "Interpreter for"} “${choice.title}”`,
);
const current = computed(() =>
  choice.override
    ? formatProfileResolution(choice.override, choice.stored)
    : choice.detected && choice.kind
      ? formatProfileResolution(choice.detected, choice.kind, choice.build)
      : "Automatic (opening not checked)",
);

/** An option's line: its id, marked when detected, then the releases that ship it. */
function optionLabel(option: ProfileOptionGroup["options"][number]): string {
  const id = option.id === choice.detected ? `${option.id} (default)` : option.id;
  return option.releases ? `${id} — ${option.releases}` : id;
}

function save(): void {
  settled = true;
  emit("save", selected.value === "" ? undefined : (selected.value as ProfileId));
}

function dismiss(): void {
  open.value = false;
}

function onDialogClose(): void {
  if (settled) return;
  settled = true;
  emit("close");
}
</script>

<template>
  <UiDialog v-model:open="open" :title data-testid="profile-picker-dialog" @closed="onDialogClose">
    <form :id="formId" class="profile-picker-form" method="dialog" @submit.prevent="save">
      <p v-if="choice.mode === 'import'" class="profile-picker-intro">
        Choose the version of Sierra's AGI interpreter this game was made for. Games built with AGI
        Studio or WinAGI usually target 2.917 or 2.936. If you are unsure, keep the default.
      </p>
      <p v-else class="profile-picker-intro">
        Current profile: <strong>{{ current }}</strong>. A running game restarts from its latest
        autosave under the new profile.
      </p>

      <label for="profile-select">Interpreter profile</label>
      <UiSelect id="profile-select" v-model="selected" block data-testid="profile-picker-select">
        <option v-if="choice.mode === 'library'" value="">
          Automatic{{ choice.detected ? ` (${choice.detected})` : "" }}
        </option>
        <optgroup v-for="group in PROFILE_GROUPS" :key="group.label" :label="group.label">
          <option v-for="opt in group.options" :key="opt.id" :value="opt.id">
            {{ optionLabel(opt) }}
          </option>
        </optgroup>
      </UiSelect>
    </form>

    <template #footer>
      <UiButton data-testid="profile-picker-keep" @click="dismiss">
        {{ choice.mode === "import" && choice.detected ? `Keep ${choice.detected}` : "Cancel" }}
      </UiButton>
      <UiButton type="submit" :form="formId" variant="primary" data-testid="profile-picker-confirm">
        Save profile
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.profile-picker-form {
  display: grid;
  gap: var(--space-3);
}
.profile-picker-intro {
  margin: 0 0 var(--space-2);
  color: var(--ink-2);
  font-size: var(--text-md);
  line-height: var(--leading);
}
.profile-picker-intro strong {
  color: var(--ink);
}
label {
  margin-top: var(--space-1);
  color: var(--ink-2);
  font-size: var(--text-sm);
}
</style>
