import {
  DEFAULT_IMAGE_MODELS,
  defaultModelEffort,
  IMAGE_MODEL_OPTIONS,
  MODEL_OPTIONS,
  modelEffortOptions,
  type ImageModelProvider,
  type ModelEffort,
} from "../../../src/agent/modelEffort.ts";
import { storageError } from "../project/gameBodyStorage.ts";

export type AiSettingsProvider = "openai" | "anthropic" | "gemini" | "stub";

interface AiProviderSettings {
  model: string;
  apiKey: string;
  effort: ModelEffort;
}

export interface AiImageSettings {
  provider: ImageModelProvider;
  model: string;
}

/** Initial spending allowance for a new AI task. */
export const DEFAULT_TASK_BUDGET_USD = 5;

export interface AiSettings {
  version: 1;
  provider: AiSettingsProvider;
  profiles: Record<AiSettingsProvider, AiProviderSettings>;
  /** Saved default provider and model for image generation; optional in older version-1 records. */
  image?: AiImageSettings;
}

type SettingsStorage = Pick<Storage, "getItem" | "setItem">;
type DefaultModels = Record<AiSettingsProvider, string>;
type AllowedModels = Record<AiSettingsProvider, readonly string[]>;

export const AI_SETTINGS_KEY = "monotio_agi.aiSettings";

const PROVIDERS = ["openai", "anthropic", "gemini", "stub"] as const;

/** Ids the settings dialog offers; any other stored id would render a blank model select. */
const KNOWN_MODEL_IDS: AllowedModels = {
  openai: MODEL_OPTIONS.openai.map((option) => option.id),
  anthropic: MODEL_OPTIONS.anthropic.map((option) => option.id),
  gemini: MODEL_OPTIONS.gemini.map((option) => option.id),
  stub: MODEL_OPTIONS.stub.map((option) => option.id),
};

const KNOWN_IMAGE_MODEL_IDS: Record<ImageModelProvider, readonly string[]> = {
  openai: IMAGE_MODEL_OPTIONS.openai.map((option) => option.id),
  gemini: IMAGE_MODEL_OPTIONS.gemini.map((option) => option.id),
};

function provider(value: unknown, allowStub: boolean): AiSettingsProvider | null {
  if (value === "openai" || value === "anthropic" || value === "gemini") return value;
  return allowStub && value === "stub" ? value : null;
}

function imageProvider(value: unknown): ImageModelProvider | null {
  return value === "openai" || value === "gemini" ? value : null;
}

/** Effective default image provider and model, falling back cleanly for records without an explicit choice. */
export function resolveImageSettings(settings: AiSettings): AiImageSettings {
  if (settings.image) return { ...settings.image };
  const hasOpenAi = settings.profiles.openai.apiKey.trim().length > 0;
  const hasGemini = settings.profiles.gemini.apiKey.trim().length > 0;
  if (settings.provider === "gemini" && (hasGemini || !hasOpenAi))
    return { provider: "gemini", model: DEFAULT_IMAGE_MODELS.gemini };
  if (hasOpenAi) return { provider: "openai", model: DEFAULT_IMAGE_MODELS.openai };
  if (hasGemini) return { provider: "gemini", model: DEFAULT_IMAGE_MODELS.gemini };
  return { provider: "openai", model: DEFAULT_IMAGE_MODELS.openai };
}

function defaults(models: DefaultModels): AiSettings {
  return {
    version: 1,
    provider: "openai",
    profiles: {
      openai: {
        model: models.openai,
        apiKey: "",
        effort: defaultModelEffort(models.openai, "openai"),
      },
      anthropic: {
        model: models.anthropic,
        apiKey: "",
        effort: defaultModelEffort(models.anthropic, "anthropic"),
      },
      gemini: {
        model: models.gemini,
        apiKey: "",
        effort: defaultModelEffort(models.gemini, "gemini"),
      },
      stub: { model: models.stub, apiKey: "", effort: defaultModelEffort(models.stub, "stub") },
    },
  };
}

/** The stored record as an object; null when absent, unreadable or not an object. */
function storedRecord(storage: SettingsStorage): Record<string, unknown> | null {
  let raw: string | null;
  try {
    raw = storage.getItem(AI_SETTINGS_KEY);
  } catch {
    return null;
  }
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function loadAiSettings(
  storage: SettingsStorage,
  models: DefaultModels,
  allowStub: boolean,
  allowedModels: AllowedModels = KNOWN_MODEL_IDS,
): AiSettings {
  const settings = defaults(models);
  const value = storedRecord(storage);
  if (!value || value["version"] !== 1) return settings;
  const profiles = value["profiles"] as Record<string, unknown> | undefined;
  for (const name of PROVIDERS) {
    const profile = profiles?.[name] as Record<string, unknown> | undefined;
    const target = settings.profiles[name];
    const model = typeof profile?.["model"] === "string" ? profile["model"].trim() : "";
    if (model && (model === models[name] || allowedModels[name].includes(model))) {
      const effort = profile?.["effort"] as ModelEffort | undefined;
      target.model = model;
      target.effort =
        effort !== undefined && modelEffortOptions(model).includes(effort)
          ? effort
          : defaultModelEffort(model, name);
    }
    if (typeof profile?.["apiKey"] === "string") target.apiKey = profile["apiKey"];
  }
  settings.provider = provider(value["provider"], allowStub) ?? "openai";
  const image = value["image"] as Record<string, unknown> | undefined;
  const parsedImageProvider = imageProvider(image?.["provider"]);
  if (parsedImageProvider) {
    const imageModel = typeof image?.["model"] === "string" ? image["model"].trim() : "";
    settings.image = {
      provider: parsedImageProvider,
      model: KNOWN_IMAGE_MODEL_IDS[parsedImageProvider].includes(imageModel)
        ? imageModel
        : DEFAULT_IMAGE_MODELS[parsedImageProvider],
    };
  }
  return settings;
}

export function validateAiSettings(storage: SettingsStorage, settings: AiSettings): void {
  const stored = storedRecord(storage);
  if (stored && stored["version"] !== 1)
    throw new Error(
      "These AI settings use an unsupported format. Update the app before changing them.",
    );
  if (settings.version !== 1) throw new Error("Unsupported AI settings version.");
  const selected = provider(settings.provider, true);
  if (!selected) throw new Error("Choose an AI provider.");
  for (const name of PROVIDERS) {
    if (!settings.profiles[name].model.trim()) throw new Error(`Choose a model for ${name}.`);
    if (!modelEffortOptions(settings.profiles[name].model).includes(settings.profiles[name].effort))
      throw new Error(`Choose a supported reasoning effort for ${name}.`);
  }
  if (settings.image !== undefined) {
    const selectedImage = imageProvider(settings.image.provider);
    if (!selectedImage) throw new Error("Choose an image provider.");
    if (!KNOWN_IMAGE_MODEL_IDS[selectedImage].includes(settings.image.model.trim()))
      throw new Error(`Choose a supported image model for ${selectedImage}.`);
  }
}

/**
 * The last characters of a saved key, as the providers' own key pages list it, or nothing for a
 * key too short to give any of it away.
 */
export function keyEnding(apiKey: string): string {
  const key = apiKey.trim();
  return key.length < 20 ? "" : key.slice(-4);
}

/** The key this browser has saved for `name` now; undefined when there are no saved settings. */
export function savedKey(name: AiSettingsProvider): string | undefined {
  if (typeof localStorage === "undefined") return undefined;
  const stored = storedRecord(localStorage)?.["profiles"] as AiSettings["profiles"] | undefined;
  return stored && String(stored[name]?.apiKey ?? "").trim();
}

/**
 * `next` with the keys the browser holds now, except those changed since `opened`: another tab
 * can have removed or saved one.
 */
export function withStoredKeys(
  storage: SettingsStorage,
  opened: AiSettings,
  next: AiSettings,
): AiSettings {
  const stored = storedRecord(storage)?.["profiles"] as AiSettings["profiles"] | undefined;
  const settings = copyAiSettings(next);
  for (const name of PROVIDERS)
    if (stored && next.profiles[name].apiKey === opened.profiles[name].apiKey)
      settings.profiles[name].apiKey = String(stored[name]?.apiKey ?? "");
  return settings;
}

export function saveAiSettings(storage: SettingsStorage, settings: AiSettings): void {
  validateAiSettings(storage, settings);
  try {
    storage.setItem(AI_SETTINGS_KEY, JSON.stringify(settings));
  } catch (error) {
    throw storageError(error);
  }
}

export function copyAiSettings(settings: AiSettings): AiSettings {
  return {
    version: 1,
    provider: settings.provider,
    profiles: {
      openai: { ...settings.profiles.openai },
      anthropic: { ...settings.profiles.anthropic },
      gemini: { ...settings.profiles.gemini },
      stub: { ...settings.profiles.stub },
    },
    ...(settings.image ? { image: { ...settings.image } } : {}),
  };
}
