import type { BetaUsage } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type OpenAI from "openai";
import type { GeminiPart } from "../../../src/agent/toolTransport.ts";
import {
  ProviderRequestError,
  classifyProviderFailure,
  cleanProviderText,
  requireKey,
  toProviderError,
  type ProviderName,
  type SdkErrorClasses,
} from "./providerFailure.ts";
import type { AgentRun } from "./agentRun.ts";
import type { LlmRequestTelemetry, LlmUsage } from "./llmTypes.ts";

/** Run a provider request; an SDK failure leaves as a ProviderRequestError with a plain message. */
export async function withProviderErrors<T>(
  provider: ProviderName,
  key: string,
  loadSdk: () => Promise<SdkErrorClasses>,
  work: () => Promise<T>,
): Promise<T> {
  const current = requireKey(provider, key);
  try {
    return await work();
  } catch (error) {
    throw toProviderError(error, provider, await loadSdk(), current);
  }
}

export class LlmResponseError extends Error {
  readonly usage: LlmUsage;
  readonly telemetry?: LlmRequestTelemetry | undefined;
  constructor(message: string, usage: LlmUsage, telemetry?: LlmRequestTelemetry) {
    super(message);
    this.name = "LlmResponseError";
    this.usage = usage;
    this.telemetry = telemetry;
  }
}

/** A reply the model cut short at its own length limit; the work before it stands. */
export class LlmLengthError extends LlmResponseError {}

export class LlmRefusalError extends LlmResponseError {
  readonly outcome = "refused";
}

export function userActionText(text: string): string {
  try {
    const event = JSON.parse(text) as Record<string, unknown>;
    if (event?.["format"] === "monotio.agi.user-action" && event["version"] === 1) return text;
  } catch {
    // Older callers supply an explanation; retain it in the structured event.
  }
  return JSON.stringify({
    format: "monotio.agi.user-action",
    version: 1,
    decision: "interruption",
    outcome: "interrupted",
    explanation: text,
  });
}

export function anthropicUsage(usage: Partial<BetaUsage> | undefined): LlmUsage {
  const input =
    (usage?.input_tokens ?? 0) +
    (usage?.cache_read_input_tokens ?? 0) +
    (usage?.cache_creation_input_tokens ?? 0);
  const total: LlmUsage = {
    input,
    output: usage?.output_tokens ?? 0,
    cachedInput: usage?.cache_read_input_tokens ?? 0,
    cacheWriteInput: usage?.cache_creation_input_tokens ?? 0,
    ordinaryInput: usage?.input_tokens ?? 0,
    ...(usage?.cache_creation
      ? {
          cacheWrite5m: usage.cache_creation.ephemeral_5m_input_tokens,
          cacheWrite1h: usage.cache_creation.ephemeral_1h_input_tokens,
        }
      : {}),
    ...(usage?.output_tokens_details
      ? { reasoningOutput: usage.output_tokens_details.thinking_tokens }
      : {}),
    ...(usage?.service_tier ? { serviceTier: usage.service_tier } : {}),
  };
  // The API excludes compaction iterations from top-level message usage.
  for (const iteration of usage?.iterations ?? []) {
    if (iteration.type !== "compaction") continue;
    total.input +=
      iteration.input_tokens +
      iteration.cache_read_input_tokens +
      iteration.cache_creation_input_tokens;
    total.output += iteration.output_tokens;
    total.cachedInput += iteration.cache_read_input_tokens;
    total.cacheWriteInput += iteration.cache_creation_input_tokens;
    total.ordinaryInput = (total.ordinaryInput ?? 0) + iteration.input_tokens;
    if (iteration.cache_creation) {
      total.cacheWrite5m =
        (total.cacheWrite5m ?? 0) + iteration.cache_creation.ephemeral_5m_input_tokens;
      total.cacheWrite1h =
        (total.cacheWrite1h ?? 0) + iteration.cache_creation.ephemeral_1h_input_tokens;
    }
  }
  return total;
}

export function recordUsage(usage: LlmUsage, total: LlmUsage): void {
  for (const key of Object.keys(usage) as (keyof LlmUsage)[]) {
    const value = usage[key];
    if (typeof value !== "number") continue;
    const bucket = total as unknown as Record<string, number | undefined>;
    bucket[key] = (bucket[key] ?? 0) + value;
  }
}

export function recordAnthropicStreamUsage(
  usage: BetaUsage,
  run: AgentRun | undefined,
  model: string,
): void {
  if (!run) return;
  if (usage.iterations?.length) {
    const totals: Record<string, LlmUsage> = {};
    for (const iteration of usage.iterations) {
      const serving = "model" in iteration ? (iteration.model ?? model) : model;
      const total = (totals[serving] ??= {
        input: 0,
        output: 0,
        cachedInput: 0,
        cacheWriteInput: 0,
      });
      recordUsage(anthropicUsage(iteration), total);
    }
    for (const [serving, total] of Object.entries(totals)) run.recordStreamUsage(total, serving);
  } else run.recordStreamUsage(anthropicUsage(usage), model);
}

export function openAiUsage(usage: OpenAI.Responses.ResponseUsage | null | undefined): LlmUsage {
  const input = usage?.input_tokens ?? 0;
  const cachedInput = usage?.input_tokens_details?.cached_tokens ?? 0;
  const cacheWriteInput = usage?.input_tokens_details?.cache_write_tokens ?? 0;
  return {
    input,
    output: usage?.output_tokens ?? 0,
    cachedInput,
    cacheWriteInput,
    ordinaryInput: input - cachedInput - cacheWriteInput,
    ...(usage?.output_tokens_details
      ? { reasoningOutput: usage.output_tokens_details.reasoning_tokens }
      : {}),
  };
}

/** Cached input over total input; undefined until a request reports input. */
export function cacheHitShare(usage: LlmUsage): number | undefined {
  return usage.input > 0 ? Math.min(1, usage.cachedInput / usage.input) : undefined;
}

/** FNV-1a fingerprint: cheap, dependency-free identity for static request sections. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/** PNG width x height from the IHDR header; 0x0 for anything else. */
export function pngPixels(png: Uint8Array): number {
  if (png.length < 24 || png[0] !== 0x89 || png[1] !== 0x50) return 0;
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return view.getUint32(16) * view.getUint32(20);
}

export function getDevBaseUrl(path: string): string | undefined {
  if (
    typeof import.meta !== "undefined" &&
    Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV)
  ) {
    const origin =
      typeof globalThis.location !== "undefined" && globalThis.location?.origin
        ? globalThis.location.origin
        : "http://localhost:5199";
    return `${origin}${path}`;
  }
  return undefined;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GeminiErrorDetail {
  reason?: string;
  fieldViolations?: { field?: string; description?: string }[];
}

export interface GeminiChunk {
  responseId?: string;
  modelVersion?: string;
  candidates?: {
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string; blockReasonMessage?: string };
  usageMetadata?: GeminiUsageMetadata;
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: GeminiErrorDetail[];
  };
}

export function geminiUsage(usage: GeminiUsageMetadata | undefined): LlmUsage {
  const input = usage?.promptTokenCount ?? 0;
  const cachedInput = usage?.cachedContentTokenCount ?? 0;
  const reasoningOutput = usage?.thoughtsTokenCount ?? 0;
  const output = (usage?.candidatesTokenCount ?? 0) + reasoningOutput;
  return {
    input,
    output,
    cachedInput,
    cacheWriteInput: 0,
    ordinaryInput: Math.max(0, input - cachedInput),
    ...(reasoningOutput > 0 ? { reasoningOutput } : {}),
  };
}

function formatGeminiErrorDetails(details: readonly GeminiErrorDetail[] | undefined): string {
  if (!Array.isArray(details) || details.length === 0) return "";
  const items: string[] = [];
  for (const detail of details) {
    if (Array.isArray(detail?.fieldViolations)) {
      for (const violation of detail.fieldViolations) {
        const field = typeof violation?.field === "string" ? violation.field.trim() : "";
        const desc = typeof violation?.description === "string" ? violation.description.trim() : "";
        if (field && desc) items.push(`${field}: ${desc}`);
        else if (desc) items.push(desc);
        else if (field) items.push(field);
      }
    }
    if (typeof detail?.reason === "string" && detail.reason.trim())
      items.push(detail.reason.trim());
  }
  return items.join("; ");
}

export function classifyGeminiHttpError(
  status: number,
  bodyText: string,
  secret = "",
): ProviderRequestError {
  let code: string | undefined;
  let type: string | undefined;
  let message = bodyText.trim() || `HTTP ${status}`;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    const errObj = Array.isArray(parsed)
      ? (parsed[0] as { error?: GeminiChunk["error"] } | undefined)?.error
      : (parsed as { error?: GeminiChunk["error"] } | undefined)?.error;
    if (errObj) {
      message = errObj.message || message;
      type = errObj.status;
      code = errObj.details?.find((detail) => typeof detail?.reason === "string")?.reason;
      const detailsText = formatGeminiErrorDetails(errObj.details);
      if (detailsText && !message.includes(detailsText)) message = `${message} (${detailsText})`;
    }
  } catch {
    // Non-JSON proxy or gateway error; classify by HTTP status.
  }
  if (/api key not valid|api_key_invalid/i.test(message)) code = "API_KEY_INVALID";
  else if (
    /token count exceeds|exceeds the maximum number of tokens|request payload size/i.test(message)
  )
    code = "request_too_large";
  const kind = classifyProviderFailure({ status, code, type });
  return new ProviderRequestError(kind, "gemini", cleanProviderText(message, secret), { status });
}

export function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return (
    error instanceof Error && (error.name === "AbortError" || error.name === "APIUserAbortError")
  );
}

export function retryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, seconds * 1000);
  }
  return 500 * 2 ** attempt;
}

export async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Read one SSE body, cancelling an unfinished reader before its lock is released. */
export async function readServerSentEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  onEvent: (payload: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const cancelOnAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancelOnAbort, { once: true });
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];
  const flushEvent = () => {
    if (!dataLines.length) return;
    const payload = dataLines.join("\n").trim();
    dataLines = [];
    if (!payload || payload === "[DONE]") return;
    onEvent(payload);
  };

  let streamDone = false;
  try {
    while (true) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line === "") flushEvent();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
    }
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }
    buffer += decoder.decode();
    if (buffer.startsWith("data:")) dataLines.push(buffer.slice(5).trimStart());
    flushEvent();
  } finally {
    signal?.removeEventListener("abort", cancelOnAbort);
    if (!streamDone) void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
