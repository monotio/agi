<script setup lang="ts">
import { computed, ref, useTemplateRef } from "vue";
import UiButton from "../ui/UiButton.vue";
import UiIconButton from "../ui/UiIconButton.vue";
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

const { settings, budgetUsd } = defineProps<{
  settings: AiSettings;
  models: Record<AiSettingsProvider, readonly { id: string; label: string }[]>;
  allowStub: boolean;
  saving: boolean;
  error: string;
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

const dialog = useTemplateRef("dialog");
const draft = ref(copyAiSettings(settings));
const draftImage = ref<AiImageSettings>(resolveImageSettings(settings));
const draftBudget = ref(budgetUsd);
const previousAgentProvider = ref<AiSettingsProvider>(settings.provider);
const imageCustomized = ref(false);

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
  draftBudget.value = budgetUsd;
  dialog.value?.showModal();
}

function close(): void {
  dialog.value?.close();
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
  next.image = { ...draftImage.value };
  emit("save", next, draftBudget.value);
}

defineExpose({ show, close });
</script>

<template>
  <dialog
    ref="dialog"
    class="ai-settings-dialog"
    aria-labelledby="ai-settings-title"
    data-testid="ai-settings-dialog"
    @close="emit('closed')"
  >
    <form method="dialog" @submit.prevent="save">
      <header>
        <h2 id="ai-settings-title">AI settings</h2>
        <UiIconButton icon="x" label="Cancel AI settings" :disabled="saving" @click="close" />
      </header>
      <div class="ai-settings-body">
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
          <template v-if="draft.provider !== 'stub'">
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
            <div class="field-label-row">
              <label for="ai-api-key">API key</label>
              <a :href="API_KEY_URLS[draft.provider]" target="_blank" rel="noopener noreferrer">
                Get an API key
              </a>
            </div>
            <input
              id="ai-api-key"
              v-model="draft.profiles[draft.provider].apiKey"
              type="password"
              autocomplete="off"
              data-testid="api-key-input"
            />
            <p class="privacy-note" data-testid="api-key-note">
              Saved in this browser and sent only to {{ PROVIDER_LABELS[draft.provider] }} with each
              request.
            </p>
          </template>
        </section>

        <section class="ai-section" aria-labelledby="ai-images-heading">
          <div class="section-head">
            <h3 id="ai-images-heading">Images</h3>
            <p class="section-note">Creates room art, characters and reference images.</p>
          </div>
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
            <input
              id="ai-image-api-key"
              v-model="draft.profiles[draftImage.provider].apiKey"
              type="password"
              autocomplete="off"
              data-testid="image-api-key-input"
            />
            <p class="privacy-note" data-testid="image-api-key-note">
              Saved in this browser and sent only to {{ imageProviderLabel }} with each request.
            </p>
          </template>
        </section>

        <section class="ai-section" aria-labelledby="task-budget-label">
          <label id="task-budget-label" for="task-budget">Budget per task · USD</label>
          <input
            id="task-budget"
            v-model.number="draftBudget"
            type="number"
            min="0.01"
            step="0.01"
            required
            data-testid="task-budget"
          />
          <p class="budget-note">
            Pauses before the next request when spent reaches this limit. A running request can
            finish above it.
          </p>
          <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
        </section>
      </div>
      <footer>
        <UiButton data-testid="ai-settings-cancel" :disabled="saving" @click="close">
          Cancel
        </UiButton>
        <UiButton type="submit" variant="primary" data-testid="ai-settings-save" :disabled="saving">
          {{ saving ? "Saving…" : "Save settings" }}
        </UiButton>
      </footer>
    </form>
  </dialog>
</template>

<style scoped>
.ai-settings-dialog {
  width: min(520px, calc(100vw - 32px));
  max-height: calc(100dvh - 32px);
  padding: 0;
  overflow: hidden;
  border: 1px solid var(--action-line);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--surface-1);
  box-shadow: var(--shadow-dialog);
  font-family: var(--font-sans);
}
.ai-settings-dialog[open] {
  display: flex;
  flex-direction: column;
}
.ai-settings-dialog::backdrop {
  background: var(--scrim);
}
form {
  display: flex;
  flex-direction: column;
  max-height: calc(100dvh - 32px);
  min-height: 0;
}
header,
footer,
.field-label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}
header {
  flex-shrink: 0;
  padding: var(--space-6) var(--space-6) var(--space-4);
}
.ai-settings-body {
  display: grid;
  gap: var(--space-5);
  min-height: 0;
  padding: var(--space-1) var(--space-6) var(--space-5);
  overflow-y: auto;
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
h2,
h3,
.section-note,
.privacy-note,
.budget-note,
.dialog-error {
  margin: 0;
}
h2 {
  color: var(--ink);
  font-size: var(--text-xl);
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
.field-label-row label {
  margin-top: 0;
}
.field-label-row {
  margin-top: var(--space-1);
}
/* The connection form keeps touch-size controls at every pointer. */
input,
form :deep(.ui-select__control) {
  min-height: var(--control-h-touch);
}
input {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-sunken);
  font: var(--text-md) / 1.4 var(--font-sans);
}
a {
  color: var(--action);
  font-size: var(--text-xs);
}
.dialog-error {
  color: var(--danger);
}
footer {
  flex-shrink: 0;
  justify-content: flex-end;
  padding: var(--space-4) var(--space-6) var(--space-6);
  border-top: 1px solid var(--hairline);
}
</style>
