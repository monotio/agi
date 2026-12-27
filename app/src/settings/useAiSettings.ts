/**
 * The AI settings dialog state and actions: provider profiles, the persisted
 * model/key/effort, the task budget, and the open/apply/close flow. App.vue
 * mounts the dialog and provides this controller; components that offer an
 * "AI provider" entry point inject it instead of receiving props.
 */
import { computed, inject, nextTick, provide, ref, watch } from "vue";
import type { InjectionKey, Ref } from "vue";
import type { EngineApi } from "../engine/engineContext.ts";
import type { AgentRunState } from "../agent/agentRun.ts";
import type { LlmConfig, ProviderType } from "../agent/llmClient.ts";
import { DEFAULT_MODELS, MODEL_OPTIONS } from "../../../src/agent/modelEffort.ts";
import {
  AI_SETTINGS_KEY,
  copyAiSettings,
  loadAiSettings,
  saveAiSettings,
  validateAiSettings,
  withStoredKeys,
  type AiSettings,
  type AiSettingsProvider,
} from "./aiSettings.ts";
import { DEFAULT_TASK_BUDGET_USD } from "./aiSettings.ts";

export type AiSettingsContext = "header" | "create" | "agent";

export interface AiSettingsDeps {
  /** The mounted AiSettings dialog (App.vue owns its template ref). */
  dialog: Readonly<Ref<{ show(): void; close(): void } | null>>;
  /** Drop held movement keys before the dialog grabs the keyboard. */
  releaseMovement(): void;
  /** The create pane's launch button: return focus lands here by default. */
  createButtonEl(): HTMLElement | null | undefined;
  /** The agent bubble's input: return focus lands here for that context. */
  agentInputEl(): HTMLElement | null | undefined;
}

export function createAiSettings(engine: EngineApi, deps: AiSettingsDeps) {
  const { state, pauseEngine, resumeEngine, updateAiConfig, openPowerUp, stopAgent } = engine;
  const testMode = import.meta.env.MODE === "test";

  const savedBudget = Number(
    localStorage.getItem("monotio_agi.taskBudget") ?? DEFAULT_TASK_BUDGET_USD,
  );
  const taskBudget = ref(
    Number.isFinite(savedBudget) && savedBudget > 0 ? savedBudget : DEFAULT_TASK_BUDGET_USD,
  );
  watch(taskBudget, (value) => {
    if (Number.isFinite(value) && value > 0)
      localStorage.setItem("monotio_agi.taskBudget", String(value));
  });
  const initialAiSettings = loadAiSettings(localStorage, DEFAULT_MODELS, testMode);
  const initialProfile = initialAiSettings.profiles[initialAiSettings.provider];
  const aiSettings = ref(initialAiSettings);
  const aiModelLabel = computed(() => {
    const { provider: current, profiles } = aiSettings.value;
    const model = profiles[current].model;
    return MODEL_OPTIONS[current].find((option) => option.id === model)?.label ?? model;
  });
  const provider = ref<ProviderType>(initialAiSettings.provider);
  const apiKey = ref(initialProfile.apiKey);
  const model = ref(initialProfile.model);
  const effort = ref(initialProfile.effort);
  const aiConfigured = computed(() => provider.value === "stub" || apiKey.value.trim().length > 0);

  const aiSettingsDialog = deps.dialog;
  const dialogRequested = ref(false);
  const aiSettingsSaving = ref(false);
  const aiSettingsError = ref("");
  const aiSettingsNote = ref("");
  const aiSettingsContext = ref<AiSettingsContext>("header");
  /** Whether the Agent answers a request in a chat; its panel says so. */
  const chatRunning = ref(false);
  /** Whether a change of the Agent waits for the creator; its button says so. */
  const changeWaits = ref(false);
  const aiTaskRunning = computed(() => chatRunning.value || state.agentTask?.status === "running");
  let aiSettingsReturnFocus: HTMLElement | null = null;
  let aiSettingsOwnedPause = false;

  function focusTarget(opener: HTMLElement | null, context: AiSettingsContext) {
    if (opener?.isConnected) return opener;
    if (context === "create") return deps.createButtonEl();
    if (context === "agent") return deps.agentInputEl();
    return document.querySelector<HTMLElement>('[data-testid="settings-menu"]');
  }

  function showAiSettings(): void {
    const dialog = aiSettingsDialog.value;
    if (!dialog) return;
    // UiDialog remembers the active control and restores it when closing.
    focusTarget(aiSettingsReturnFocus, aiSettingsContext.value)?.focus({ preventScroll: true });
    dialog.show();
  }

  async function openAiSettings(event: Event | null, context: AiSettingsContext): Promise<void> {
    aiSettingsContext.value = context;
    aiSettingsError.value = "";
    aiSettingsNote.value = "";
    aiSettingsReturnFocus =
      event?.currentTarget instanceof HTMLElement
        ? event.currentTarget
        : (deps.createButtonEl() ?? null);
    deps.releaseMovement();
    if (state.phase === "running" && !state.paused) {
      pauseEngine("aiSettings");
      aiSettingsOwnedPause = true;
    }
    const alreadyMounted = aiSettingsDialog.value !== null;
    dialogRequested.value = true;
    if (alreadyMounted) {
      await nextTick();
      showAiSettings();
    }
  }

  watch(aiSettingsDialog, () => {
    if (dialogRequested.value) showAiSettings();
  });

  function llmConfig(): LlmConfig {
    return {
      provider: provider.value,
      apiKey: apiKey.value.trim(),
      model: model.value.trim(),
      effort: effort.value,
      budgetUsd: taskBudget.value,
    };
  }

  async function applyAiSettings(draft: AiSettings, budgetUsd: number): Promise<void> {
    aiSettingsSaving.value = true;
    aiSettingsError.value = "";
    aiSettingsNote.value = "";
    const opened = aiSettings.value;
    try {
      validateAiSettings(localStorage, draft);
      const { checkChangedKeys } = await import("./keyCheck.ts");
      const checked = await checkChangedKeys(opened, draft);
      if (checked.refusal) aiSettingsError.value = checked.refusal;
      else {
        await storeAiSettings(opened, checked.settings, budgetUsd);
        // The dialog stays open to say what the check could not settle or left out.
        if (checked.note) aiSettingsNote.value = checked.note;
        else aiSettingsDialog.value?.close();
      }
    } catch (error) {
      aiSettingsError.value = `Could not apply AI settings: ${String(error).replace(/^Error: /, "")}`;
    } finally {
      aiSettingsSaving.value = false;
    }
  }

  /** Forget one provider's key at once, in storage and in the Agent; the rest stays as saved. */
  async function removeAiKey(name: AiSettingsProvider): Promise<void> {
    aiSettingsSaving.value = true;
    aiSettingsError.value = "";
    aiSettingsNote.value = "";
    try {
      const settings = copyAiSettings(aiSettings.value);
      settings.profiles[name].apiKey = "";
      await storeAiSettings(aiSettings.value, settings, taskBudget.value, true);
    } catch (error) {
      aiSettingsError.value = `Could not remove the key. Try again. (${String(error).replace(/^Error: /, "")})`;
    } finally {
      aiSettingsSaving.value = false;
    }
  }

  /** Save the changes from `opened` to `settings`. */
  async function storeAiSettings(
    opened: AiSettings,
    settings: AiSettings,
    budgetUsd: number,
    keyRemoved = false,
  ): Promise<void> {
    const profile = settings.profiles[settings.provider];
    const config: LlmConfig = {
      provider: settings.provider,
      apiKey: profile.apiKey.trim(),
      model: profile.model.trim(),
      effort: profile.effort,
      budgetUsd,
    };
    let accepted = false;
    const commit = () => {
      accepted = true;
      // Another tab can have removed or saved a key while this save waited.
      const merged = withStoredKeys(localStorage, opened, settings);
      saveAiSettings(localStorage, merged);
      aiSettings.value = merged;
      taskBudget.value = budgetUsd;
      provider.value = merged.provider;
      model.value = merged.profiles[merged.provider].model;
      apiKey.value = merged.profiles[merged.provider].apiKey;
      effort.value = merged.profiles[merged.provider].effort;
      config.apiKey = apiKey.value.trim();
    };
    // The settings belong to no game: when it changed or closed meanwhile, they are saved again.
    await updateAiConfig(config, commit, keyRemoved).catch((error: unknown) => {
      if (accepted) throw error;
      return updateAiConfig(config, commit, keyRemoved);
    });
    if (state.powerUp.open && !state.powerUp.busy) await openPowerUp(llmConfig());
  }

  // A key that another tab saves or removes counts here at once. Requests read the saved key
  // themselves (requireKey).
  window.addEventListener("storage", ({ key }) => {
    if (key !== AI_SETTINGS_KEY) return;
    aiSettings.value = withStoredKeys(localStorage, aiSettings.value, aiSettings.value);
    apiKey.value = aiSettings.value.profiles[provider.value].apiKey;
  });

  /** Stop a running task when the key it runs on is removed, here or in another tab. */
  function stopWithoutKey(task: () => AgentRunState | null | undefined, stop: () => void): void {
    watch(aiSettings, ({ profiles }, before) => {
      const { status, provider: used } = task() ?? {};
      if (status !== "running" || !used) return;
      if (before.profiles[used].apiKey && !profiles[used].apiKey) stop();
    });
  }
  stopWithoutKey(() => state.agentTask, stopAgent);

  // Development only: fill missing keys from the dev server's environment
  // (devProviderKeys.ts). Builds and test mode drop this branch entirely.
  if (import.meta.env.MODE === "development")
    void import("./devProviderKeys.ts")
      .then(({ settingsWithDevKeys }) => settingsWithDevKeys(aiSettings.value))
      .then((next) => next && storeAiSettings(aiSettings.value, next, taskBudget.value))
      .catch((error: unknown) => console.warn("The dev server's keys were not saved.", error));

  function onAiSettingsClosed(): void {
    if (aiSettingsOwnedPause) {
      aiSettingsOwnedPause = false;
      resumeEngine("aiSettings");
    }
    const returnFocus = aiSettingsReturnFocus;
    const context = aiSettingsContext.value;
    aiSettingsReturnFocus = null;
    nextTick(() => {
      // Saving can remove the opener. Use its fallback only if focus is still on the page.
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      focusTarget(returnFocus, context)?.focus({ preventScroll: true });
    });
  }

  return {
    testMode,
    dialogRequested,
    taskBudget,
    aiSettings,
    aiModelLabel,
    provider,
    apiKey,
    model,
    effort,
    aiConfigured,
    aiSettingsSaving,
    aiSettingsError,
    aiSettingsNote,
    aiSettingsContext,
    aiTaskRunning,
    chatRunning,
    changeWaits,
    stopWithoutKey,
    openAiSettings,
    applyAiSettings,
    removeAiKey,
    onAiSettingsClosed,
    llmConfig,
  };
}

export type AiSettingsApi = ReturnType<typeof createAiSettings>;

const aiSettingsKey: InjectionKey<AiSettingsApi> = Symbol("agi-ai-settings");

export function provideAiSettings(api: AiSettingsApi): void {
  provide(aiSettingsKey, api);
}

export function useAiSettings(): AiSettingsApi {
  const api = inject(aiSettingsKey);
  if (!api) throw new Error("useAiSettings: App.vue did not provide the AI settings controller");
  return api;
}

export function useOptionalAiSettings(): AiSettingsApi | null {
  return inject(aiSettingsKey, null);
}
