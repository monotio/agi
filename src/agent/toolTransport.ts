import type { AgentToolImage, AgentToolResult } from "./agentState.ts";
import type { ToolDefinition } from "./tools.ts";
import { sha256Hex } from "../crypto.ts";

export interface ToolContent {
  text: string;
  images: readonly AgentToolImage[];
}

export type OpenAiToolBlock =
  { type: "input_text"; text: string } | { type: "input_image"; detail: "high"; image_url: string };
export type AnthropicToolBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: {
        type: "base64";
        media_type: "image/png" | "image/jpeg" | "image/webp";
        data: string;
      };
    };

/**
 * Per-image limits every image sent to a model must meet, from Anthropic's
 * vision limits (the tighter provider): 10 MB of base64 per image, and at
 * most 2000 px a side once a request carries more than 20 images, which a
 * long authoring conversation soon does.
 * https://platform.claude.com/docs/en/build-with-claude/vision#request-limits
 */
export const PROVIDER_IMAGE_BYTES = 7_500_000;
export const PROVIDER_IMAGE_EDGE = 2000;

/**
 * Longest edge of a stored reference image; an upload is downscaled to it at
 * intake. An AGI picture is 160x168, so 1024 keeps about six source pixels
 * per game pixel for read_reference_image regions, and it is below the 1568 px
 * Anthropic resizes to, so the model sees the stored pixels. A full view
 * costs about 1,400 input tokens (width x height / 750).
 */
export const REFERENCE_WORKING_EDGE = 1024;

/**
 * Serialized-character budget per `details` field. Larger fields move to the
 * session's diagnostic store, retrievable by read_diagnostic; the compact
 * projection keeps scalars, revisions, counts and verdict fields.
 */
const DETAIL_FIELD_BUDGET = 8000;

/**
 * Scalar payload kept inside an evicted field's summary. Room, ego position,
 * modal state and observation identity are small leaves that must survive
 * even when they share a field with an unbounded inventory or object table.
 */
const SUMMARY_SCALAR_BUDGET = 220;
const SUMMARY_SCALAR_CHARS = 80;

/**
 * Bounded stand-in for an evicted field: `{ truncated: true, ... }` keeps the
 * field's scalar leaves verbatim and replaces each nested collection with a
 * count, so the model retains the essential context and knows exactly what
 * the diagnostic store still holds.
 */
function fieldSummary(value: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(value)) return { truncated: true, items: value.length };
  if (typeof value === "string")
    return { truncated: true, chars: value.length, head: value.slice(0, 120) };
  if (value === null || typeof value !== "object") return undefined;
  const summary: Record<string, unknown> = { truncated: true };
  let used = 0;
  let omitted = 0;
  for (const [key, leaf] of Object.entries(value)) {
    if (Array.isArray(leaf)) {
      summary[key] = { truncated: true, items: leaf.length };
      continue;
    }
    // A leaf that serializes small — scalar or compact object like an origin
    // record — stays verbatim so essential context survives the eviction.
    const s = leaf === undefined ? undefined : JSON.stringify(leaf);
    if (
      s !== undefined &&
      s.length <= SUMMARY_SCALAR_CHARS &&
      used + key.length + s.length <= SUMMARY_SCALAR_BUDGET
    ) {
      summary[key] = leaf;
      used += key.length + s.length;
      continue;
    }
    if (leaf !== null && typeof leaf === "object")
      summary[key] = { truncated: true, keys: Object.keys(leaf).length };
    else if (typeof leaf === "string") summary[key] = { truncated: true, chars: leaf.length };
    else omitted++;
  }
  if (omitted > 0) summary["omittedScalars"] = omitted;
  return summary;
}

/**
 * The compact model-facing projection of one tool result. The full result is
 * persisted in `store` so nothing is lost; the model sees small fields
 * verbatim plus a diagnosticId pointer for the evicted ones. The default id
 * names the content, so a later task can never reuse one an earlier
 * transcript mentions. Apply it once, when a result enters the conversation:
 * earlier transcript items are never rewritten.
 */
export function projectToolResult(
  result: AgentToolResult,
  store: Map<string, AgentToolResult>,
  id?: string,
): AgentToolResult {
  const details = result.details;
  if (!details) return result;
  const kept: Record<string, unknown> = {};
  const evicted: string[] = [];
  let evictedText = "";
  for (const [key, value] of Object.entries(details)) {
    let serialized: string | undefined;
    try {
      serialized = JSON.stringify(value);
    } catch {
      serialized = undefined;
    }
    if (serialized !== undefined && serialized.length <= DETAIL_FIELD_BUDGET) {
      kept[key] = value;
      continue;
    }
    evicted.push(key);
    evictedText += `${key}:${serialized}\n`;
    const summary = fieldSummary(value);
    if (summary !== undefined) {
      try {
        if (JSON.stringify(summary).length <= DETAIL_FIELD_BUDGET) kept[key] = summary;
      } catch {
        /* an unserializable summary just stays evicted */
      }
    }
  }
  if (!evicted.length) return result;
  id ??= `d${sha256Hex(new TextEncoder().encode(evictedText)).slice(0, 10)}`;
  store.set(id, result);
  return {
    ...result,
    message: `${result.message ?? ""}\nDiagnostic ${id} holds the full result; read_diagnostic with its id retrieves fields or pages.`,
    details: { ...kept, diagnosticId: id, truncatedFields: evicted },
  };
}

export function splitToolResult(result: AgentToolResult): ToolContent {
  const { images, audio, ...metadata } = result;
  // Current authoring connections accept text and images. A local audio preview
  // must not leak WAV bytes into JSON or be mistaken for model listening.
  if (audio?.length) {
    metadata.details = {
      ...metadata.details,
      audioPreviews: audio.map(({ caption, mimeType, wav }) => ({
        caption,
        mimeType,
        bytes: wav.byteLength,
        delivery: "Local listening preview; audio is not sent to the model.",
      })),
    };
  }
  // Read tools expose source as both human-readable text and structured data.
  // The model needs it once; local callers retain the full tool result.
  const source = metadata.details?.["source"];
  if (typeof source === "string" && metadata.message?.includes(source)) {
    const details = { ...metadata.details };
    delete details["source"];
    metadata.details = details;
  }
  const text = JSON.stringify(metadata, (_key, value: unknown) => {
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      throw new Error("Binary tool data belongs in image attachments, not model text");
    }
    return value;
  });
  return { text, images: images ?? [] };
}

export function openAiToolContent(content: ToolContent): OpenAiToolBlock[] {
  const blocks: OpenAiToolBlock[] = [{ type: "input_text", text: content.text }];
  for (const image of content.images) {
    blocks.push({ type: "input_text", text: image.caption });
    blocks.push({
      type: "input_image",
      detail: "high",
      image_url: `data:${image.mime ?? "image/png"};base64,${imageBase64(image.png)}`,
    });
  }
  return blocks;
}

export function anthropicToolContent(content: ToolContent): AnthropicToolBlock[] {
  const blocks: AnthropicToolBlock[] = [{ type: "text", text: content.text }];
  for (const image of content.images) {
    blocks.push({ type: "text", text: image.caption });
    blocks.push({
      type: "image",
      source: {
        type: "base64",
        media_type: image.mime ?? "image/png",
        data: imageBase64(image.png),
      },
    });
  }
  return blocks;
}

export interface AnthropicToolDefinition {
  name: string;
  description: string;
  input_schema: ToolDefinition["parameters"];
}

/**
 * Converts the shared catalog for the Anthropic Messages API. The schemas are
 * sent as written; tool handlers, assembler and container validate arguments.
 * Never set `strict: true` here: Anthropic compiles strict tools into a
 * constrained grammar with limits this catalog exceeds — numeric, string and
 * array constraints are rejected outright, at most 20 tools may be strict, at
 * most 16 parameters may be nullable or union-typed, and even 8 of these tools
 * overflow the compiled grammar, observed against the live API. OpenAI
 * strict mode keeps the same catalog.
 */
export function anthropicToolDefinitions(
  tools: readonly ToolDefinition[],
): AnthropicToolDefinition[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters,
  }));
}

export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  is_error: boolean;
  content: AnthropicToolBlock[];
}

/**
 * Builds the Anthropic tool_result block for a tool outcome. The API rejects
 * `is_error: true` unless every block is text ("all content must be type
 * `text` if `is_error` is true"), so a failure that returns images (a failed
 * playtest with frames) keeps its images and relies on the JSON text's
 * `success: false`; text-only failures keep the flag.
 */
export function anthropicToolResult(
  toolUseId: string,
  result: AgentToolResult,
): AnthropicToolResultBlock {
  const content = splitToolResult(result);
  return {
    type: "tool_result",
    tool_use_id: toolUseId,
    is_error: !result.success && content.images.length === 0,
    content: anthropicToolContent(content),
  };
}

interface GeminiInlineData {
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  data: string;
  displayName?: string;
}

export type GeminiPart =
  | { text: string; thought?: boolean; thoughtSignature?: string }
  | { inlineData: GeminiInlineData }
  | {
      functionCall: { name: string; args: Record<string, unknown>; id?: string };
      thoughtSignature?: string;
    }
  | {
      functionResponse: {
        name: string;
        id?: string;
        response: Record<string, unknown>;
        parts?: { inlineData: GeminiInlineData }[];
      };
    };

export interface GeminiToolDeclaration {
  name: string;
  description: string;
  parametersJsonSchema: ToolDefinition["parameters"];
}

/** Converts the shared catalog to Gemini v1beta functionDeclarations using standard JSON Schema. */
export function geminiToolDefinitions(tools: readonly ToolDefinition[]): GeminiToolDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parametersJsonSchema: tool.parameters,
  }));
}

/** Converts a user message and optional attached images into Gemini content parts. */
export function geminiUserParts(content: ToolContent): GeminiPart[] {
  const parts: GeminiPart[] = [{ text: content.text }];
  for (const image of content.images) {
    parts.push({ text: image.caption });
    parts.push({
      inlineData: {
        mimeType: image.mime ?? "image/png",
        data: imageBase64(image.png),
      },
    });
  }
  return parts;
}

/**
 * Builds one Gemini functionResponse part. Images travel as multimodal
 * `functionResponse.parts` referenced from the structured JSON payload so binary
 * bytes stay out of text and remain visible to the model.
 */
export function geminiToolResponse(
  name: string,
  result: AgentToolResult,
  wireId?: string,
): Extract<GeminiPart, { functionResponse: unknown }> {
  const content = splitToolResult(result);
  let parsed: Record<string, unknown>;
  try {
    const raw: unknown = JSON.parse(content.text);
    parsed =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : { output: content.text };
  } catch {
    parsed = { output: content.text };
  }
  const mediaParts: { inlineData: GeminiInlineData }[] = [];
  if (content.images.length) {
    const refs: { caption: string; image: { $ref: string } }[] = [];
    for (const [index, image] of content.images.entries()) {
      const mimeType = image.mime ?? "image/png";
      const ext = mimeType.split("/")[1] ?? "png";
      const displayName = `${name}-image-${index + 1}.${ext}`;
      refs.push({ caption: image.caption, image: { $ref: displayName } });
      mediaParts.push({
        inlineData: {
          mimeType,
          displayName,
          data: imageBase64(image.png),
        },
      });
    }
    parsed = { ...parsed, renderedImages: refs };
  }
  return {
    functionResponse: {
      name,
      ...(wireId ? { id: wireId } : {}),
      response: parsed,
      ...(mediaParts.length ? { parts: mediaParts } : {}),
    },
  };
}

/** Debugging keeps byte counts; the actual image remains in the provider request. */
export function serializeAgentLog(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    ArrayBuffer.isView(item) || item instanceof ArrayBuffer
      ? { binaryBytes: item.byteLength }
      : item,
  );
}

/** RFC 4648 encoding without Node or browser globals, including subarray views. */
function imageBase64(bytes: Uint8Array): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const chunks: string[] = [];
  let chunk = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const bits = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    chunk +=
      alphabet[(bits >>> 18) & 63]! +
      alphabet[(bits >>> 12) & 63]! +
      (i + 1 < bytes.length ? alphabet[(bits >>> 6) & 63]! : "=") +
      (i + 2 < bytes.length ? alphabet[bits & 63]! : "=");
    if (chunk.length >= 32768) {
      chunks.push(chunk);
      chunk = "";
    }
  }
  chunks.push(chunk);
  return chunks.join("");
}
