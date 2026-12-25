<script setup lang="ts">
import { computed, ref, useId, watch } from "vue";
import UiBanner from "../ui/UiBanner.vue";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiInput from "../ui/UiInput.vue";
import UiSelect from "../ui/UiSelect.vue";
import ProviderKeyField from "./ProviderKeyField.vue";
import {
  DEFAULT_IMAGE_MODELS,
  defaultModelEffort,
  IMAGE_MODEL_OPTIONS,
  modelEffortOptions,
  offeredModels,
  type ImageModelProvider,
  type ModelOption,
} from "../../../src/agent/modelEffort.ts";
import {
  copyAiSettings,
  resolveImageSettings,
  type AiImageSettings,
  type AiSettings,
  type AiSettingsProvider,
} from "./aiSettings.ts";

const { settings, models, budgetUsd, note } = defineProps<{
  settings: AiSettings;
  models: Record<AiSettingsProvider, readonly ModelOption[]>;
  allowStub: boolean;
  saving: boolean;
  error: string;
  /** What to say about settings that were just saved. */
  note: string;
  taskRunning: boolean;
  budgetUsd: number;
}>();
const emit = defineEmits<{
  save: [settings: AiSettings, budgetUsd: number];
  removeKey: [provider: AiSettingsProvider];
  closed: [];
}>();

const PROVIDER_LABELS: Record<Exclude<AiSettingsProvider, "stub">, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

const API_KEY_URLS: Record<Exclude<AiSettingsProvider, "stub">, string> = {
  openai: "https://platform.openai.com/api-keys",
  anthropic: "https://platform.claude.com/settings/keys",
  gemini: "https://aistudio.google.com/apikey",
};

const open = ref(false);
const formId = useId();
const draft = ref(copyAiSettings(settings));
const draftImage = ref<AiImageSettings>(resolveImageSettings(settings));
const draftBudget = ref(budgetUsd);
const previousAgentProvider = ref<AiSettingsProvider>(settings.provider);
const imageCustomized = ref(false);
/** Keys typed since the dialog opened. A saved key stays out of the form. */
const typedKeys = ref(noKeys());
/** Counts openings, so that a field opened again starts afresh. */
const opened = ref(0);
const edited = ref(false);
/** Saved with a note: the dialog waits for Done, or for the next change. */
const savedNote = computed(() => (edited.value ? "" : note));

const modelChoices = computed(() => {
  const name = draft.value.provider;
  return offeredModels(models[name], settings.profiles[name].model);
});
const imageSharesAgentKey = computed(() => draft.value.provider === draftImage.value.provider);
const imageProviderLabel = computed(() => PROVIDER_LABELS[draftImage.value.provider]);
const imageApiKeyLinkLabel = computed(() =>
  draftImage.value.provider === "gemini" ? "Get a Google Gemini key" : "Get an OpenAI key",
);

function noKeys(): Record<AiSettingsProvider, string> {
  return { openai: "", anthropic: "", gemini: "", stub: "" };
}

// A key that was just saved is a saved key like any other; one that was left out stays typed.
watch(
  () => settings,
  ({ profiles }) => {
    for (const name of Object.keys(typedKeys.value) as AiSettingsProvider[])
      if (typedKeys.value[name] === profiles[name].apiKey) typedKeys.value[name] = "";
  },
);

function show(): void {
  draft.value = copyAiSettings(settings);
  draftImage.value = resolveImageSettings(settings);
  previousAgentProvider.value = settings.provider;
  imageCustomized.value = false;
  typedKeys.value = noKeys();
  opened.value++;
  draftBudget.value = budgetUsd;
  open.value = true;
}

function close(): void {
  open.value = false;
}

function onAgentProviderChange(): void {
  const prev = previousAgentProvider.value;
  const next = draft.value.provider;
  previousAgentProvider.value = next;
  const wasMirroringDefault =
    (prev === "openai" || prev === "gemini") &&
    draftImage.value.provider === prev &&
    draftImage.value.model === DEFAULT_IMAGE_MODELS[prev];
  if (
    !imageCustomized.value &&
    (next === "openai" || next === "gemini") &&
    (settings.image === undefined || wasMirroringDefault)
  ) {
    draftImage.value = { provider: next, model: DEFAULT_IMAGE_MODELS[next] };
  }
}

function applyModelDefault(): void {
  const profile = draft.value.profiles[draft.value.provider];
  profile.effort = defaultModelEffort(profile.model);
}

function onImageProviderChange(): void {
  imageCustomized.value = true;
  draftImage.value.model = DEFAULT_IMAGE_MODELS[draftImage.value.provider];
}

function onImageModelChange(): void {
  imageCustomized.value = true;
}

function imageOptionsFor(provider: ImageModelProvider): readonly { id: string; label: string }[] {
  return IMAGE_MODEL_OPTIONS[provider];
}

function save(): void {
  if (!Number.isFinite(draftBudget.value) || draftBudget.value <= 0) return;
  const next = copyAiSettings(draft.value);
  for (const [name, profile] of Object.entries(next.profiles)) {
    const provider = name as AiSettingsProvider;
    profile.apiKey = typedKeys.value[provider].trim()
      ? typedKeys.value[provider]
      : settings.profiles[provider].apiKey;
  }
  next.image = { ...draftImage.value };
  edited.value = false;
  emit("save", next, draftBudget.value);
}

defineExpose({ show, close });
</script>

<template>
  <UiDialog
    v-model:open="open"
    title="AI settings"
    data-testid="ai-settings-dialog"
    :close-disabled="saving"
    @closed="emit('closed')"
  >
    <form
      :id="formId"
      class="ai-settings-form"
      method="dialog"
      @submit.prevent="save"
      @input="edited = true"
    >
      <section class="ai-section" aria-labelledby="ai-agent-heading">
        <div class="section-head">
          <h3 id="ai-agent-heading">Agent</h3>
          <p class="section-note">Builds rooms, stories and code.</p>
          <p v-if="taskRunning" class="section-note" data-testid="ai-task-running">
            The current task keeps its model and budget.
          </p>
        </div>
        <label for="ai-provider">Provider</label>
        <UiSelect
          id="ai-provider"
          v-model="draft.provider"
          block
          data-testid="provider-select"
          @change="onAgentProviderChange"
        >
          <option value="openai">OpenAI</option>
          <option value="anthropic">Anthropic</option>
          <option value="gemini">Google Gemini</option>
          <option v-if="allowStub" value="stub">Offline test provider</option>
        </UiSelect>
        <div class="ai-pair" :class="{ 'ai-pair--single': draft.provider === 'stub' }">
          <div class="ai-field">
            <label for="ai-model">Model</label>
            <UiSelect
              id="ai-model"
              v-model="draft.profiles[draft.provider].model"
              block
              data-testid="model-select"
              @change="applyModelDefault"
            >
              <option v-for="option in modelChoices" :key="option.id" :value="option.id">
                {{ option.label }}
              </option>
            </UiSelect>
          </div>
          <div v-if="draft.provider !== 'stub'" class="ai-field">
            <label for="ai-effort">Reasoning effort</label>
            <UiSelect
              id="ai-effort"
              v-model="draft.profiles[draft.provider].effort"
              block
              data-testid="effort-select"
            >
              <option
                v-for="effort in modelEffortOptions(draft.profiles[draft.provider].model)"
                :key="effort"
                :value="effort"
              >
                {{ effort }}
                {{
                  effort === defaultModelEffort(draft.profiles[draft.provider].model)
                    ? "(default)"
                    : ""
                }}
              </option>
            </UiSelect>
          </div>
        </div>
        <template v-if="draft.provider !== 'stub'">
          <div class="field-label-row">
            <label for="ai-api-key">API key</label>
            <a :href="API_KEY_URLS[draft.provider]" target="_blank" rel="noopener noreferrer">
              Get an API key
            </a>
          </div>
          <ProviderKeyField
            id="ai-api-key"
            :key="`${opened}-${draft.provider}`"
            v-model="typedKeys[draft.provider]"
            name="API key"
            :provider="PROVIDER_LABELS[draft.provider]"
            :saved="settings.profiles[draft.provider].apiKey"
            :busy="saving"
            @remove="emit('removeKey', draft.provider)"
          />
        </template>
        <label for="task-budget">Budget per task · USD</label>
        <UiInput
          id="task-budget"
          v-model.number="draftBudget"
          type="number"
          min="0.01"
          step="0.01"
          required
          data-testid="task-budget"
        />
        <p class="budget-note">
          Pauses before the next request when spent reaches this limit. A running request can finish
          above it.
        </p>
      </section>

      <section class="ai-section" aria-labelledby="ai-images-heading">
        <div class="section-head">
          <h3 id="ai-images-heading">Images</h3>
          <p class="section-note">Creates room art, characters and reference images.</p>
        </div>
        <div class="ai-pair">
          <div class="ai-field">
            <label for="ai-image-provider">Provider</label>
            <UiSelect
              id="ai-image-provider"
              v-model="draftImage.provider"
              block
              data-testid="image-provider-select"
              @change="onImageProviderChange"
            >
              <option value="gemini">Google Gemini</option>
              <option value="openai">OpenAI</option>
            </UiSelect>
          </div>
          <div class="ai-field">
            <label for="ai-image-model">Model</label>
            <UiSelect
              id="ai-image-model"
              v-model="draftImage.model"
              block
              data-testid="image-model-select"
              @change="onImageModelChange"
            >
              <option
                v-for="option in imageOptionsFor(draftImage.provider)"
                :key="option.id"
                :value="option.id"
              >
                {{ option.label }}
              </option>
            </UiSelect>
          </div>
        </div>
        <p v-if="imageSharesAgentKey" class="privacy-note" data-testid="image-key-shared">
          Uses your {{ imageProviderLabel }} API key.
        </p>
        <template v-else>
          <div class="field-label-row">
            <label for="ai-image-api-key">{{ imageProviderLabel }} API key</label>
            <a
              :href="API_KEY_URLS[draftImage.provider]"
              target="_blank"
              rel="noopener noreferrer"
              data-testid="image-api-key-link"
            >
              {{ imageApiKeyLinkLabel }}
            </a>
          </div>
          <ProviderKeyField
            id="ai-image-api-key"
            :key="`${opened}-${draftImage.provider}`"
            v-model="typedKeys[draftImage.provider]"
            name="image API key"
            :provider="imageProviderLabel"
            :saved="settings.profiles[draftImage.provider].apiKey"
            :busy="saving"
            testid="image-"
            @remove="emit('removeKey', draftImage.provider)"
          />
        </template>
      </section>
    </form>

    <template #footer>
      <!-- Beside the buttons, where it shows however far the form is scrolled. -->
      <UiBanner v-if="error" class="ai-settings-answer" tone="danger">{{ error }}</UiBanner>
      <UiBanner v-else-if="savedNote" class="ai-settings-answer" data-testid="ai-settings-note">
        {{ savedNote }}
      </UiBanner>
      <UiButton v-if="savedNote" variant="primary" data-testid="ai-settings-done" @click="close">
        Done
      </UiButton>
      <template v-else>
        <UiButton data-testid="ai-settings-cancel" :disabled="saving" @click="close">
          Cancel
        </UiButton>
        <UiButton
          type="submit"
          :form="formId"
          variant="primary"
          data-testid="ai-settings-save"
          :disabled="saving"
        >
          {{ saving ? "Saving…" : "Save settings" }}
        </UiButton>
      </template>
    </template>
  </UiDialog>
</template>

<style scoped>
.ai-settings-form {
  display: grid;
  gap: var(--space-5);
}
.ai-settings-answer {
  width: 100%;
}
.ai-section {
  display: grid;
  gap: var(--space-2);
}
.ai-section + .ai-section {
  padding-top: var(--space-4);
  border-top: 1px solid var(--hairline);
}
.section-head {
  display: grid;
  gap: var(--space-0);
}
h3,
.section-note,
.privacy-note,
.budget-note {
  margin: 0;
}
h3 {
  color: var(--ink);
  font-size: var(--text-lg);
  font-weight: var(--weight-semibold);
}
.section-note,
.privacy-note,
.budget-note {
  color: var(--ink-2);
  font-size: var(--text-sm);
  line-height: var(--leading);
}
label {
  margin-top: var(--space-1);
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  margin-top: var(--space-1);
}
.field-label-row label {
  margin-top: 0;
}
.ai-pair {
  display: grid;
  gap: var(--space-2) var(--space-3);
}
.ai-field {
  display: grid;
  gap: var(--space-1);
  min-width: 0;
}
@media (min-width: 520px) {
  .ai-pair:not(.ai-pair--single) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
.ai-settings-form :deep(.ui-input),
.ai-settings-form :deep(.ui-select__control) {
  min-height: var(--control-h);
}
@media (pointer: coarse) {
  .ai-settings-form :deep(.ui-input),
  .ai-settings-form :deep(.ui-select__control) {
    min-height: var(--control-h-touch);
  }
}
a {
  color: var(--action);
  font-size: var(--text-xs);
}
</style>
