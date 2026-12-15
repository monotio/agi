/**
 * Vendor-neutral image generation contract for the creative workflow.
 *
 * A provider adapter captures one explicit request behind an opaque prepared
 * handle, exposes a detached summary for review, and returns one validated
 * image offer. This module owns the shared contract, provider routing, and
 * response-text hygiene; endpoint mechanics stay in each vendor adapter.
 */
import {
  CREATIVE_LIMITS,
  type BlobRef,
  type VersionRef,
} from "../../../../src/creative/catalog.ts";
import type { CreativeImageFormat } from "../../../../src/creative/imageHeader.ts";

/** What the user asked for; transport decides the endpoint, not the name. */
export type CreativeImageKind = "generate" | "variation" | "edit";
/** The intended destination role, captured for review. */
export type CreativeImageRole = "room" | "character" | "object" | "inspiration";
export type CreativeImageQuality = "low" | "medium" | "high" | "xhigh" | "max";
export type CreativeImageBackground = "opaque" | "transparent";

/** Why a prepare or submit refused. Stable; UI and tests branch on it. */
export type CreativeImageFailure =
  /** The capability record refuses the option before any request exists. */
  | "unsupported"
  /** A local bound refused the offer: bytes, count, prompt, mask shape. */
  | "invalid-request"
  /** The credentials callback returned nothing usable. */
  | "no-key"
  /** Authentication rejected (401 or an auth error code). */
  | "auth"
  /** The key cannot reach the selected model or API (403/404). */
  | "model-access"
  /** Billing or quota exhaustion; resubmitting unchanged will not help. */
  | "quota"
  /** 429 or a rate-limit error code; the user may resubmit later. */
  | "rate-limit"
  /** The provider refused the request itself: 400-class, moderation, user-correctable. */
  | "user-error"
  /** fetch-level failure: offline, DNS or a browser network/CORS block. */
  | "transport"
  /** The caller's AbortSignal fired. */
  | "cancelled"
  /** The measured request timeout elapsed. */
  | "timeout"
  /** The response envelope, base64 or decoded header failed validation. */
  | "invalid-output"
  /** The prepared handle is unknown, consumed or belongs to another provider. */
  | "stale"
  /** A job is already in flight on this provider instance. */
  | "busy";

/** Token accounting the provider returned; absent stays absent, never a fabricated zero. */
export interface CreativeImageUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly inputTextTokens?: number;
  readonly inputImageTokens?: number;
  /** Cached image input, included in inputImageTokens by the provider. */
  readonly inputCachedTokens?: number;
  readonly outputImageTokens?: number;
  /** Text and thinking output tokens billed separately from image output (Gemini). */
  readonly outputTextTokens?: number;
}

export class CreativeImageError extends Error {
  readonly reason: CreativeImageFailure;
  /** Which image provider raised this error. */
  readonly provider?: "openai" | "gemini";
  /** Local sub-reason ("oversize", "mask-alpha", ...) or the provider's error.code. */
  readonly code?: string;
  /** HTTP status when a response arrived. */
  readonly status?: number;
  /** Provider request identity when delivered; useful for support. */
  readonly requestId?: string;
  /** Provider-reported token usage when a billed response was rejected locally. */
  readonly usage?: CreativeImageUsage;
  /** A fetch-class failure a browser CORS block can also produce. */
  readonly possiblyCors: boolean;
  constructor(
    reason: CreativeImageFailure,
    message: string,
    options?: {
      provider?: "openai" | "gemini";
      code?: string;
      status?: number;
      requestId?: string;
      usage?: CreativeImageUsage;
      possiblyCors?: boolean;
      cause?: unknown;
    },
  ) {
    super(message);
    this.name = "CreativeImageError";
    this.reason = reason;
    this.possiblyCors = options?.possiblyCors ?? false;
    if (options?.provider !== undefined) this.provider = options.provider;
    if (options?.code !== undefined) this.code = options.code;
    if (options?.status !== undefined) this.status = options.status;
    if (options?.requestId !== undefined) this.requestId = options.requestId;
    if (options?.usage !== undefined) this.usage = options.usage;
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * What one configured model can honor — capability-based admission, checked
 * locally before any request exists. Lists hold concrete values only: the
 * adapter never auto-chooses a size, quality or background.
 */
export interface CreativeImageModel {
  readonly id: string;
  readonly label: string;
  /** Which BYOK provider serves this model; omitted defaults to "openai". */
  readonly provider?: "openai" | "gemini";
  /** Accepts image inputs on the provider's edit or multimodal generation path. */
  readonly edits: boolean;
  /** Documented provider partial-image events. */
  readonly streaming?: boolean;
  /** Accepts a same-format/same-size PNG mask bound to the first image. */
  readonly mask: boolean;
  /** Accepts an input fidelity setting. */
  readonly inputFidelity: boolean;
  readonly qualities: readonly CreativeImageQuality[];
  /** Exact "WIDTHxHEIGHT" strings the record admits. */
  readonly sizes: readonly string[];
  /** Documented custom dimensions. */
  readonly customSizes?: boolean;
  readonly backgrounds: readonly CreativeImageBackground[];
}

export interface CreativeImageLimits {
  /** Selected image inputs on one request: the asset plus approved references. */
  readonly maxInputImages: number;
  /** Encoded bytes per input image, mask or returned original. */
  readonly maxEncodedBytes: number;
  /** Total encoded input bytes, mask included. */
  readonly maxInputBytesTotal: number;
  /** Prompt length in UTF-16 code units. */
  readonly maxPromptLength: number;
  /** Whole-body response ceiling; covers the 4/3 base64 expansion of the output cap. */
  readonly maxResponseBytes: number;
  /** Baseline whole-job timeout; quality and pixel count extend it. */
  readonly timeoutMs: number;
}

/** Shared engineering admission bounds — a policy ceiling, not a promised dollar cost. */
export const CREATIVE_IMAGE_PROVIDER_LIMITS: CreativeImageLimits = Object.freeze({
  maxInputImages: 16,
  maxEncodedBytes: CREATIVE_LIMITS.maxFileBytes,
  maxInputBytesTotal: 16 * 1024 * 1024,
  maxPromptLength: 32000,
  maxResponseBytes: 12 * 1024 * 1024,
  timeoutMs: 180_000,
});

/** One approved image input: encoded original bytes plus the identity/roles the caller asserts. */
export interface CreativeImageMaterial {
  /** The catalog identity of the source or board entry this material came from. */
  readonly identity: VersionRef;
  /** Board roles the caller asserts, for example "style" or "exact-source". */
  readonly roles: readonly string[];
  /** Encoded PNG, JPEG or WebP original; the sniffed header wins over any claim. */
  readonly bytes: Uint8Array;
}

export interface CreativeImageRequest {
  readonly kind: CreativeImageKind;
  readonly role: CreativeImageRole;
  readonly model: string;
  readonly prompt: string;
  /** Exact "WIDTHxHEIGHT" admitted by the model record. */
  readonly size: string;
  readonly quality: CreativeImageQuality;
  readonly background: CreativeImageBackground;
  /** Edit-only hint for how strongly inputs steer the result. */
  readonly inputFidelity?: "low" | "high";
  /** The selected asset an edit or variation departs from; the mask binds to it. */
  readonly asset?: CreativeImageMaterial;
  /** Additional approved references leaving the browser. */
  readonly references?: readonly CreativeImageMaterial[];
  /** PNG mask, same format and dimensions as `asset`; edit kind only. */
  readonly mask?: { readonly bytes: Uint8Array };
}

/** What one image input contributes to the detached review summary. */
interface CreativeImageMaterialSummary {
  readonly identity: VersionRef;
  readonly roles: readonly string[];
  readonly hash: string;
  readonly byteLength: number;
  /** Sniffed canonical MIME — never the caller's claim. */
  readonly mime: string;
  readonly width: number;
  readonly height: number;
}

/**
 * The detached review record: exactly what would leave the browser and the
 * bounds it was admitted under. Carries no credentials and no live
 * references into the caller's objects; mutating it changes nothing the
 * wire sees.
 */
export interface CreativeImageSummary {
  readonly provider: "openai" | "gemini";
  readonly kind: CreativeImageKind;
  readonly role: CreativeImageRole;
  readonly model: string;
  readonly endpoint:
    "/v1/images/generations" | "/v1/images/edits" | `/v1beta/models/${string}:generateContent`;
  readonly transport: "json" | "multipart";
  readonly prompt: string;
  readonly promptCodeUnits: number;
  readonly count: 1;
  readonly size: string;
  readonly quality: CreativeImageQuality;
  readonly background: CreativeImageBackground;
  readonly outputFormat: "png" | "image";
  readonly inputFidelity?: "low" | "high";
  /** The asset first (mask order), then the approved references. */
  readonly images: readonly CreativeImageMaterialSummary[];
  readonly mask?:
    | {
        readonly hash: string;
        readonly byteLength: number;
        readonly width: number;
        readonly height: number;
      }
    | undefined;
  readonly totalInputBytes: number;
  readonly limits: CreativeImageLimits;
}

/** The opaque prepared handle: the summary is for review; the wire data lives server-side of it. */
export interface PreparedCreativeImage {
  readonly summary: CreativeImageSummary;
}

/**
 * One generated original, ready for the same canonical intake an upload
 * takes. It carries detached bytes and request evidence for image intake.
 */
export interface CreativeImageOffer {
  /** The request actually sent — the same detached summary. */
  readonly summary: CreativeImageSummary;
  /** Descriptor for `encodedBytes`. */
  readonly encoded: BlobRef;
  /** The exact encoded image the provider returned, owned by this offer. */
  readonly encodedBytes: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly format: CreativeImageFormat;
  /** `background: "transparent"` was requested and sent; the PNG may carry alpha. */
  readonly transparent: boolean;
  /** Provider-reported usage, only when actually returned. */
  readonly usage?: CreativeImageUsage;
  /** Provider request identity, when delivered. */
  readonly requestId?: string;
  /** Provider `created` timestamp, when delivered. */
  readonly created?: number;
}

/** Supplies the user's own key. Called only inside submit, exactly once per submit. */
export type CreativeImageCredentials = () =>
  string | null | undefined | Promise<string | null | undefined>;

export interface CreativeImageProvider {
  /** The capability table this instance admits. */
  readonly models: Readonly<Record<string, CreativeImageModel>>;
  /** True while a submit is in flight. */
  readonly busy: boolean;
  /**
   * Capture and validate a request. Pure and synchronous: copies every
   * offered byte, checks capabilities and bounds, and returns an opaque
   * handle plus a detached summary. Never touches credentials or the
   * network.
   */
  prepare(request: CreativeImageRequest): PreparedCreativeImage;
  /**
   * Consume a prepared handle once: ask credentials, send the one request,
   * validate the response into an offer. Handles are single-use; a prepared
   * handle from another instance, a forged one or a consumed one refuses
   * `stale`.
   */
  submit(
    prepared: PreparedCreativeImage,
    options?: { readonly signal?: AbortSignal; readonly onPartial?: (bytes: Uint8Array) => void },
  ): Promise<CreativeImageOffer>;
}

/** Replace a credential wherever untrusted provider text might echo it. */
function scrubImageSecret(text: string, secret: string): string {
  return secret === "" ? text : text.split(secret).join("[key]");
}

/** Scrub and bound untrusted text; empty or non-string input stays absent. */
export function boundedMessage(value: unknown, max: number, secret: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const safe = scrubImageSecret(value, secret);
  const trimmed = safe.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** The base64 alphabet index; -1 marks anything outside it. */
const B64_VALUES = new Int16Array(128).fill(-1);
{
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) B64_VALUES[alphabet.charCodeAt(i)] = i;
}

function invalidBase64(message: string, code: string): CreativeImageError {
  return new CreativeImageError("invalid-output", message, { code });
}

/**
 * Strict base64: canonical quartets, '=' padding only where it belongs, and
 * the decoded length proven against the bound before the buffer exists.
 * Gemini inline data may wrap lines; OpenAI image output remains strict.
 */
export function decodeBase64Strict(
  text: string,
  maxBytes: number,
  options?: { readonly ignoreWhitespace?: boolean },
): Uint8Array {
  const compact = options?.ignoreWhitespace === true ? text.replace(/\s+/g, "") : text;
  if (compact.length === 0 || compact.length % 4 !== 0)
    throw invalidBase64("The provider returned malformed base64.", "base64");
  let padding = 0;
  if (compact.endsWith("==")) padding = 2;
  else if (compact.endsWith("=")) padding = 1;
  const byteLength = (compact.length / 4) * 3 - padding;
  if (byteLength < 1 || byteLength > maxBytes)
    throw invalidBase64(
      `The provider's image decodes past the ${maxBytes / 1024 / 1024} MB output bound.`,
      "oversize",
    );
  const out = new Uint8Array(byteLength);
  const lastQuartet = compact.length - 4;
  for (let i = 0; i < compact.length; i += 4) {
    const last = i === lastQuartet;
    let block = 0;
    for (let j = 0; j < 4; j++) {
      const code = compact.charCodeAt(i + j);
      if (code === 0x3d) {
        // '=' closes the result; it may sit only in the tail slots of the
        // final quartet, exactly `padding` of them.
        if (!last || j < 4 - padding)
          throw invalidBase64("The provider returned malformed base64.", "base64");
        block <<= 6;
        continue;
      }
      if (code >= 128 || B64_VALUES[code]! < 0)
        throw invalidBase64("The provider returned malformed base64.", "base64");
      block = (block << 6) | B64_VALUES[code]!;
    }
    const offset = (i / 4) * 3;
    if (offset < byteLength) out[offset] = (block >>> 16) & 0xff;
    if (offset + 1 < byteLength) out[offset + 1] = (block >>> 8) & 0xff;
    if (offset + 2 < byteLength) out[offset + 2] = block & 0xff;
  }
  return out;
}

/**
 * Combines multiple image providers under one `CreativeImageProvider`
 * interface, routing each `prepare`/`submit` by model id.
 */
export function createMultiImageProvider(
  providers: readonly CreativeImageProvider[],
): CreativeImageProvider {
  const models: Record<string, CreativeImageModel> = {};
  const ownerByModel = new Map<string, CreativeImageProvider>();
  for (const provider of providers) {
    for (const [id, model] of Object.entries(provider.models)) {
      models[id] = model;
      ownerByModel.set(id, provider);
    }
  }
  const frozenModels = Object.freeze(models);
  const ownerByPrepared = new WeakMap<PreparedCreativeImage, CreativeImageProvider>();

  return {
    models: frozenModels,
    get busy() {
      return providers.some((provider) => provider.busy);
    },
    prepare(request: CreativeImageRequest): PreparedCreativeImage {
      const owner = ownerByModel.get(request.model);
      if (!owner)
        throw new CreativeImageError(
          "unsupported",
          `The model "${String(request.model)}" is not available.`,
          { code: "model" },
        );
      const prepared = owner.prepare(request);
      ownerByPrepared.set(prepared, owner);
      return prepared;
    },
    async submit(prepared, submitOptions) {
      const owner = ownerByPrepared.get(prepared);
      if (!owner)
        throw new CreativeImageError("stale", "That prepared request is stale; prepare it again.");
      if (providers.some((provider) => provider.busy))
        throw new CreativeImageError(
          "busy",
          "A generation is already running; wait for it or cancel it first.",
        );
      return owner.submit(prepared, submitOptions);
    },
  };
}
