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
import { AgentCancelledError, type AgentRun } from "./agentRun.ts";
import type {
  AgentImageGenerateOutcome,
  AgentImageGenerateRequest,
  AgentImageGenerator,
} from "../../../src/agent/imageGenTools.ts";
import type {
  OpenAiImageProvider,
  OpenAiImageRequest,
} from "../studio/creative/openaiImageProvider.ts";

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

function supportsNativeTransparency(provider: ImageModelProvider, model: string): boolean {
  if (provider === "openai") return model !== "gpt-image-2";
  return model === "gemini-nano-banana-3";
}

function scrubSecret(message: string, secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return message;
  return message.split(trimmed).join("[key]");
}

/**
 * Create a per-session image generator backed by the user's Images settings.
 * Each session owns its own transport instance so concurrent Studio and Agent
 * requests never collide.
 */
export function createAgentImageGenerator(
  options: AgentImageGeneratorOptions,
): AgentImageGenerator {
  let providerPromise: Promise<OpenAiImageProvider> | undefined;
  let requestSeq = 0;

  async function loadProvider(): Promise<OpenAiImageProvider> {
    if (!providerPromise) {
      providerPromise = Promise.all([
        import("../studio/creative/openaiImageProvider.ts"),
        import("../studio/creative/geminiImageProvider.ts"),
      ]).then(([openaiMod, geminiMod]) => {
        const openai = openaiMod.createOpenAiImageProvider({
          credentials: () => options.settings().profiles.openai.apiKey.trim(),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        const gemini = geminiMod.createGeminiImageProvider({
          credentials: () => options.settings().profiles.gemini.apiKey.trim(),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        });
        return geminiMod.createMultiImageProvider([openai, gemini]);
      });
    }
    return providerPromise;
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

      const [provider, spendMod] = await Promise.all([
        loadProvider(),
        import("../studio/creative/imageSpend.ts"),
      ]);

      const modelRecord = provider.models[image.model];
      const canBeTransparent =
        request.transparent && (modelRecord?.backgrounds.includes("transparent") ?? false);
      const allowedQualities = modelRecord?.qualities ?? ["low", "medium", "high"];
      const quality = allowedQualities.includes(request.quality)
        ? request.quality
        : allowedQualities.includes("medium")
          ? "medium"
          : allowedQualities[0]!;

      const providerReq: OpenAiImageRequest = {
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
        return provider.submit(prepared, signal ? { signal } : undefined);
      };

      const activeRun = options.run?.() ?? undefined;
      try {
        const offer = activeRun
          ? await activeRun.runToolRequest(request.toolName, (signal) => execute(signal))
          : await execute();

        const spend = spendMod.imageReportedSpend(offer.summary.model, offer.usage);
        activeRun?.recordImageSpend(spend);

        const mime =
          offer.format === "jpeg"
            ? "image/jpeg"
            : offer.format === "webp"
              ? "image/webp"
              : "image/png";
        const decoded = await decode(offer.encodedBytes, mime);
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
        if (error instanceof AgentCancelledError) throw error;
        // Record any provider-reported usage attached to an output error (e.g. blocked output).
        if (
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
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        return { ok: false, error: scrubSecret(rawMessage, apiKey) };
      }
    },
  };
}
