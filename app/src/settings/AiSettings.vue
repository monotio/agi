<script setup lang="ts">
import { computed, ref, useId } from "vue";
import UiBanner from "../ui/UiBanner.vue";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiInput from "../ui/UiInput.vue";
import UiSelect from "../ui/UiSelect.vue";
import {
  DEFAULT_IMAGE_MODELS,
  defaultModelEffort,
  IMAGE_MODEL_OPTIONS,
  modelEffortOptions,
  type ImageModelProvider,
} from "../../../src/agent/modelEffort.ts";
import {
  copyAiSettings,
  resolveImageSettings,
  type AiImageSettings,
  type AiSettings,
  type AiSettingsProvider,
} from "./aiSettings.ts";

const { settings, budgetUsd, note } = defineProps<{
  settings: AiSettings;
  models: Record<AiSettingsProvider, readonly { id: string; label: string }[]>;
  allowStub: boolean;
  saving: boolean;
  error: string;
  /** What to say about settings that were just saved. */
  note: string;
  budgetUsd: number;
}>();
const emit = defineEmits<{
  save: [settings: AiSettings, budgetUsd: number];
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
const showAgentKey = ref(false);
const showImageKey = ref(false);
const edited = ref(false);
/** Saved with a note: the dialog waits for Done, or for the next change. */
const savedNote = computed(() => (edited.value ? "" : note));

const imageSharesAgentKey = computed(() => draft.value.provider === draftImage.value.provider);
const imageProviderLabel = computed(() => PROVIDER_LABELS[draftImage.value.provider]);
const imageApiKeyLinkLabel = computed(() =>
  draftImage.value.provider === "gemini" ? "Get a Google Gemini key" : "Get an OpenAI key",
);

function show(): void {
  draft.value = copyAiSettings(settings);
  draftImage.value = resolveImageSettings(settings);
  previousAgentProvider.value = settings.provider;
  imageCustomized.value = false;
  showAgentKey.value = false;
  showImageKey.value = false;
  draftBudget.value = budgetUsd;
  open.value = true;
}

function close(): void {
  open.value = false;
}

function onAgentProviderChange(): void {
  showAgentKey.value = false;
  showImageKey.value = false;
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
  showAgentKey.value = false;
  showImageKey.value = false;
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
              <option v-for="option in models[draft.provider]" :key="option.id" :value="option.id">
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
          <div class="api-key-row">
            <UiInput
              id="ai-api-key"
              v-model="draft.profiles[draft.provider].apiKey"
              :type="showAgentKey ? 'text' : 'password'"
              autocomplete="off"
              data-testid="api-key-input"
            />
            <UiButton
              size="sm"
              variant="ghost"
              :aria-label="showAgentKey ? 'Hide API key' : 'Show API key'"
              data-testid="api-key-toggle"
              @click="showAgentKey = !showAgentKey"
            >
              {{ showAgentKey ? "Hide" : "Show" }}
            </UiButton>
          </div>
          <p class="privacy-note" data-testid="api-key-note">
            Saved in this browser and sent only to {{ PROVIDER_LABELS[draft.provider] }} with each
            request. {{ PROVIDER_LABELS[draft.provider] }} bills your account for each request.
          </p>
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
          <div class="api-key-row">
            <UiInput
              id="ai-image-api-key"
              v-model="draft.profiles[draftImage.provider].apiKey"
              :type="showImageKey ? 'text' : 'password'"
              autocomplete="off"
              data-testid="image-api-key-input"
            />
            <UiButton
              size="sm"
              variant="ghost"
              :aria-label="showImageKey ? 'Hide image API key' : 'Show image API key'"
              data-testid="image-api-key-toggle"
              @click="showImageKey = !showImageKey"
            >
              {{ showImageKey ? "Hide" : "Show" }}
            </UiButton>
          </div>
          <p class="privacy-note" data-testid="image-api-key-note">
            Saved in this browser and sent only to {{ imageProviderLabel }} with each request.
            {{ imageProviderLabel }} bills your account for each request.
          </p>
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
.api-key-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.api-key-row :deep(.ui-input) {
  flex: 1;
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
