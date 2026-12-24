/**
 * Browser/app host adapter that connects the authoring agent's pure
 * `AgentImageGenerator` contract to the configured Images provider
 * (Gemini Nano Banana 3 / OpenAI GPT Image), lazily importing Studio creative
 * transports so Play boot and Create shell stay off the image-transport path.
 */
import { loadAiSettings, resolveImageSettings, type AiSettings } from "../settings/aiSettings.ts";
import {
  DEFAULT_MODELS,
  IMAGE_MODEL_OPTIONS,
  type ImageModelProvider,
} from "../../../src/agent/modelEffort.ts";
import { createLazySingleton } from "../engine/lazySingleton.ts";
import { AgentCancelledError, type AgentRun } from "./agentRun.ts";
import {
  cleanProviderText,
  creativeImageFailureKind,
  providerFailureMessage,
} from "./providerFailure.ts";
import type {
  AgentImageGenerateOutcome,
  AgentImageGenerateRequest,
  AgentImageGenerator,
} from "../../../src/agent/imageGenTools.ts";
import type {
  CreativeImageProvider,
  CreativeImageRequest,
} from "../studio/creative/imageProvider.ts";

interface DecodedImageData {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface AgentImageGeneratorOptions {
  /** Reads current AI settings (checked lazily so AI Settings updates take effect immediately). */
  readonly settings: () => AiSettings;
  /** Optional active task run for AbortSignal, budget checkpoints, live progress and spend tracking. */
  readonly run?: () => AgentRun | null | undefined;
  /** Optional custom fetch (tests). */
  readonly fetch?: typeof fetch;
  /** Optional custom image decoder (Node tests without browser ImageBitmap). */
  readonly decodeImage?: (bytes: Uint8Array, mime: string) => Promise<DecodedImageData>;
}

const EMPTY_STORAGE = {
  getItem: () => null,
  setItem: () => {},
};

/** Safely read persisted AI settings when `localStorage` is available (browser or test). */
export function readStoredAiSettings(): AiSettings {
  const testMode =
    typeof import.meta !== "undefined" &&
    (import.meta as { env?: { MODE?: string } }).env?.MODE === "test";
  try {
    if (typeof localStorage !== "undefined")
      return loadAiSettings(localStorage, DEFAULT_MODELS, testMode);
  } catch {
    // Ignore unavailable storage (e.g. Node unit tests).
  }
  return loadAiSettings(EMPTY_STORAGE, DEFAULT_MODELS, testMode);
}

/** Whether the given AI settings have an API key configured for the selected Images provider. */
export function hasConfiguredImageGenerator(settings: AiSettings): boolean {
  const image = resolveImageSettings(settings);
  return settings.profiles[image.provider].apiKey.trim().length > 0;
}

/** Friendly label for the active Images model when configured, or null when no Images key is set. */
export function configuredImageModelLabel(settings: AiSettings): string | null {
  if (!hasConfiguredImageGenerator(settings)) return null;
  const image = resolveImageSettings(settings);
  const option = IMAGE_MODEL_OPTIONS[image.provider].find((entry) => entry.id === image.model);
  return option?.label ?? image.model;
}

/** One line for the creator: an image the provider refused or could not make, and why. */
function imageNotice(
  error: unknown,
  image: { readonly provider: ImageModelProvider; readonly model: string },
): string {
  const label =
    IMAGE_MODEL_OPTIONS[image.provider].find((entry) => entry.id === image.model)?.label ??
    image.model;
  const { reason, status } = (error ?? {}) as { reason?: unknown; status?: unknown };
  if (reason === "user-error") return `${label} refused to draw an image.`;
  const kind =
    typeof reason === "string"
      ? creativeImageFailureKind(reason, typeof status === "number" ? status : undefined)
      : undefined;
  const missing = `${label} made no image.`;
  return kind ? `${missing} ${providerFailureMessage(kind, image.provider)}` : missing;
}

function supportsNativeTransparency(provider: ImageModelProvider, model: string): boolean {
  if (provider === "openai") return model !== "gpt-image-2";
  return model === "gemini-nano-banana-3";
}

/**
 * Create a per-session image generator backed by the user's Images settings.
 * Each session owns its own transport instance so concurrent Studio and Agent
 * requests never collide.
 */
export function createAgentImageGenerator(
  options: AgentImageGeneratorOptions,
): AgentImageGenerator {
  const openaiLoader = createLazySingleton(async (): Promise<CreativeImageProvider> => {
    const openaiMod = await import("../studio/creative/openaiImageProvider.ts");
    return openaiMod.createOpenAiImageProvider({
      credentials: () => options.settings().profiles.openai.apiKey.trim(),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  });
  const geminiLoader = createLazySingleton(async (): Promise<CreativeImageProvider> => {
    const geminiMod = await import("../studio/creative/geminiImageProvider.ts");
    return geminiMod.createGeminiImageProvider({
      credentials: () => options.settings().profiles.gemini.apiKey.trim(),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  });
  const spendLoader = createLazySingleton(() => import("../studio/creative/imageSpend.ts"));
  let requestSeq = 0;

  function loadProvider(kind: ImageModelProvider): Promise<CreativeImageProvider> {
    return kind === "gemini" ? geminiLoader.load() : openaiLoader.load();
  }

  async function decode(bytes: Uint8Array, mime: string): Promise<DecodedImageData> {
    if (options.decodeImage) return options.decodeImage(bytes, mime);
    const intakeMod = await import("../references/creativeImageDecode.ts");
    const blob = new Blob([bytes.slice()], { type: mime });
    const decoded = await intakeMod.decodeCreativeImage(blob);
    return {
      width: decoded.normalized.width,
      height: decoded.normalized.height,
      rgba: decoded.pixels,
    };
  }

  return {
    get provider(): ImageModelProvider {
      return resolveImageSettings(options.settings()).provider;
    },
    get model(): string {
      return resolveImageSettings(options.settings()).model;
    },
    get supportsTransparency(): boolean {
      const image = resolveImageSettings(options.settings());
      return supportsNativeTransparency(image.provider, image.model);
    },
    async generate(request: AgentImageGenerateRequest): Promise<AgentImageGenerateOutcome> {
      const settings = options.settings();
      const image = resolveImageSettings(settings);
      const apiKey = settings.profiles[image.provider].apiKey.trim();
      if (!apiKey) {
        return {
          ok: false,
          error: `Add a ${image.provider === "gemini" ? "Google Gemini" : "OpenAI"} API key in AI settings → Images to generate art.`,
        };
      }

      const activeRun = options.run?.() ?? undefined;
      let submitted = false;
      let settled = false;
      let spendMod: Awaited<ReturnType<typeof spendLoader.load>> | undefined;
      try {
        const [provider, loadedSpend] = await Promise.all([
          loadProvider(image.provider),
          spendLoader.load(),
        ]);
        spendMod = loadedSpend;

        const modelRecord = provider.models[image.model];
        const canBeTransparent =
          request.transparent && (modelRecord?.backgrounds.includes("transparent") ?? false);
        const allowedQualities = modelRecord?.qualities ?? ["low", "medium", "high"];
        const quality = allowedQualities.includes(request.quality)
          ? request.quality
          : allowedQualities.includes("medium")
            ? "medium"
            : allowedQualities[0]!;

        const providerReq: CreativeImageRequest = {
          kind: request.kind,
          role: request.role,
          model: image.model,
          prompt: request.prompt,
          size: request.size,
          quality,
          background: canBeTransparent ? "transparent" : "opaque",
          ...(request.sourceImage
            ? {
                asset: {
                  identity: { id: `agent-src-${++requestSeq}`, incarnation: "agent", revision: 0 },
                  roles: ["exact-source"],
                  bytes: request.sourceImage.bytes,
                },
              }
            : {}),
        };

        const execute = async (signal?: AbortSignal) => {
          const prepared = await provider.prepare(providerReq);
          submitted = true;
          return provider.submit(prepared, signal ? { signal } : undefined);
        };

        const offer = activeRun
          ? await activeRun.runToolRequest(request.toolName, (signal) => execute(signal))
          : await execute();

        const spend = spendMod.imageReportedSpend(offer.summary.model, offer.usage);
        activeRun?.recordImageSpend(spend);
        settled = true;

        const mime =
          offer.format === "jpeg"
            ? "image/jpeg"
            : offer.format === "webp"
              ? "image/webp"
              : "image/png";
        const decoded = await decode(offer.encodedBytes, mime);
        activeRun?.assertActive();
        return {
          ok: true,
          image: {
            width: decoded.width,
            height: decoded.height,
            rgba: decoded.rgba,
            encodedBytes: offer.encodedBytes,
            mime,
          },
        };
      } catch (error) {
        if (!settled && submitted) {
          if (
            spendMod &&
            error &&
            typeof error === "object" &&
            "usage" in error &&
            (error as { usage?: unknown }).usage !== undefined
          ) {
            const spend = spendMod.imageReportedSpend(
              image.model,
              (error as { usage?: Parameters<typeof spendMod.imageReportedSpend>[1] }).usage,
            );
            activeRun?.recordImageSpend(spend);
          } else {
            activeRun?.recordImageSpend({ amount: 0, priceKnown: true, incomplete: true });
          }
        }
        if (error instanceof AgentCancelledError) throw error;
        const rawMessage = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          error: cleanProviderText(rawMessage, apiKey),
          notice: imageNotice(error, image),
        };
      }
    },
  };
}
