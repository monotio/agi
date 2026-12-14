import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { encodePngGrayscale1 } from "../../src/picture/png.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { buildBinarySelectionMaskPng } from "../src/studio/creative/creativeSelectionComposite.ts";
import {
  GEMINI_IMAGE_LIMITS,
  GEMINI_IMAGE_MODELS,
  createGeminiImageProvider,
} from "../src/studio/creative/geminiImageProvider.ts";
import {
  OPENAI_IMAGE_MODELS,
  createOpenAiImageProvider,
} from "../src/studio/creative/openaiImageProvider.ts";
import {
  CreativeImageError,
  createMultiImageProvider,
} from "../src/studio/creative/imageProvider.ts";

function tinyPng(width = 8, height = 6): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) rgba.set([0, 170, 170, 255], i);
  return encodePngRgba(width, height, rgba);
}

/** Minimal valid 1×1 baseline JPEG (SOI + APP0 + DQT + SOF0 + EOI). */
function tinyJpeg(): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x20, 0x01, 0x01, 0x11,
    0x00, 0xff, 0xd9,
  ]);
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

test("Gemini image provider sends x-goog-api-key, maps aspectRatio/imageSize, and parses PNG + JPEG offers", async () => {
  const calls: { url: string; key: string | null; body: Record<string, unknown> }[] = [];
  let replyFormat: "png" | "jpeg" = "png";
  const provider = createGeminiImageProvider({
    credentials: () => "gm-image-secret",
    baseUrl: "https://example.test",
    fetch: async (input, init) => {
      calls.push({
        url: String(input),
        key: new Headers(init?.headers).get("x-goog-api-key"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      const bytes = replyFormat === "png" ? tinyPng(12, 8) : tinyJpeg();
      return new Response(
        JSON.stringify({
          responseId: "resp-img-1",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { text: "planning layout", thought: true },
                  {
                    inlineData: {
                      mimeType: replyFormat === "png" ? "image/png" : "image/jpeg",
                      data: toBase64(bytes),
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            candidatesTokenCount: 1290,
            thoughtsTokenCount: 40,
            totalTokenCount: 1450,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 120 }],
            candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.deepEqual(Object.keys(provider.models), [
    "gemini-nano-banana-3",
    "gemini-3.1-flash-image",
    "gemini-3-pro-image",
  ]);
  assert.equal(GEMINI_IMAGE_MODELS["gemini-nano-banana-3"]?.mask, true);
  assert.deepEqual(GEMINI_IMAGE_MODELS["gemini-nano-banana-3"]?.backgrounds, [
    "opaque",
    "transparent",
  ]);
  assert.equal(GEMINI_IMAGE_LIMITS.maxInputImages, 14);
  assert.equal(GEMINI_IMAGE_MODELS["gemini-3.1-flash-image"]?.mask, false);
  assert.equal(GEMINI_IMAGE_MODELS["gemini-3-pro-image"]?.provider, "gemini");

  const prepared = provider.prepare({
    kind: "generate",
    role: "room",
    model: "gemini-3.1-flash-image",
    prompt: "A moonlit lighthouse",
    size: "1536x1024",
    quality: "medium",
    background: "opaque",
  });
  assert.equal(prepared.summary.provider, "gemini");
  assert.equal(prepared.summary.endpoint, "/v1beta/models/gemini-3.1-flash-image:generateContent");
  const offer = await provider.submit(prepared);
  assert.equal(offer.format, "png");
  assert.equal(offer.width, 12);
  assert.equal(offer.height, 8);
  assert.equal(offer.encoded.mime, "image/png");
  assert.deepEqual(offer.usage, {
    inputTokens: 120,
    outputTokens: 1330,
    totalTokens: 1450,
    inputTextTokens: 120,
    inputImageTokens: 0,
    outputImageTokens: 1290,
    outputTextTokens: 40,
  });
  assert.equal(
    calls[0]?.url,
    "https://example.test/v1beta/models/gemini-3.1-flash-image:generateContent",
  );
  assert.equal(calls[0]?.key, "gm-image-secret");
  assert.deepEqual(calls[0]?.body["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "3:2", imageSize: "1K" },
  });

  // Consumed handle refuses stale.
  await assert.rejects(
    provider.submit(prepared),
    (err: unknown) => err instanceof CreativeImageError && err.reason === "stale",
  );

  // Nano Banana 2 low quality sends the documented "512" token (never "512px").
  const lowPrepared = provider.prepare({
    kind: "generate",
    role: "room",
    model: "gemini-3.1-flash-image",
    prompt: "A tiny lantern",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
  });
  await provider.submit(lowPrepared);
  assert.deepEqual(calls[1]?.body["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "1:1", imageSize: "512" },
  });

  // Nano Banana Pro medium quality maps to 2K (safe under the 16 MiP intake cap) and accepts JPEG.
  replyFormat = "jpeg";
  const proPrepared = provider.prepare({
    kind: "variation",
    role: "character",
    model: "gemini-3-pro-image",
    prompt: "Give her a red cloak",
    size: "1024x1536",
    quality: "medium",
    background: "opaque",
    asset: {
      identity: { id: "a1", incarnation: "run", revision: 1 },
      roles: ["exact-source"],
      bytes: tinyPng(4, 4),
    },
  });
  const proOffer = await provider.submit(proPrepared);
  assert.equal(proOffer.format, "jpeg");
  assert.equal(proOffer.encoded.mime, "image/jpeg");
  assert.equal(proOffer.width, 32);
  assert.equal(proOffer.height, 16);
  assert.deepEqual(calls[2]?.body["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "2:3", imageSize: "2K" },
  });
  const sentParts = (calls[2]?.body["contents"] as { parts: unknown[] }[])[0]!.parts;
  assert.equal(sentParts.length, 2);
  assert.ok("inlineData" in (sentParts[0] as Record<string, unknown>));

  // Nano Banana Pro rejects "high" (4K) locally so 5056×3392 cannot exceed the 16 MiP intake cap.
  assert.throws(
    () =>
      provider.prepare({
        kind: "generate",
        role: "room",
        model: "gemini-3-pro-image",
        prompt: "A towering castle",
        size: "1536x1024",
        quality: "high",
        background: "opaque",
      }),
    (err: unknown) =>
      err instanceof CreativeImageError && err.reason === "unsupported" && err.code === "quality",
  );
});

test("Gemini image provider refuses mask edits locally, classifies HTTP/safety errors, and scrubs keys", async () => {
  const png = tinyPng(4, 4);
  let mode: "auth" | "quota" | "safety" | "no-image" = "auth";
  const provider = createGeminiImageProvider({
    credentials: () => "gm-super-secret",
    baseUrl: "https://example.test",
    fetch: async () => {
      if (mode === "auth")
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: "API key not valid: gm-super-secret",
              status: "INVALID_ARGUMENT",
              details: [{ reason: "API_KEY_INVALID" }],
            },
          }),
          { status: 400 },
        );
      if (mode === "quota")
        return new Response(
          JSON.stringify({
            error: { code: 429, message: "Too many requests", status: "RESOURCE_EXHAUSTED" },
          }),
          { status: 429 },
        );
      if (mode === "safety")
        return new Response(
          JSON.stringify({
            candidates: [{ finishReason: "IMAGE_SAFETY", content: { role: "model", parts: [] } }],
          }),
        );
      return new Response(
        JSON.stringify({
          candidates: [
            { finishReason: "STOP", content: { role: "model", parts: [{ text: "no img" }] } },
          ],
        }),
      );
    },
  });

  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-3.1-flash-image",
        prompt: "Replace the sky",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "a", incarnation: "r", revision: 0 }, roles: [], bytes: png },
        mask: { bytes: png },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError && err.reason === "unsupported" && err.code === "mask",
  );

  const req = () =>
    provider.prepare({
      kind: "generate",
      role: "room",
      model: "gemini-3.1-flash-image",
      prompt: "Forest",
      size: "1024x1024",
      quality: "low",
      background: "opaque",
    });

  await assert.rejects(provider.submit(req()), (err: unknown) => {
    assert.ok(err instanceof CreativeImageError);
    assert.equal(err.reason, "auth");
    assert.equal(err.provider, "gemini");
    assert.ok(!err.message.includes("gm-super-secret"), "secret key is scrubbed from error text");
    return true;
  });

  mode = "quota";
  await assert.rejects(
    provider.submit(req()),
    (err: unknown) => err instanceof CreativeImageError && err.reason === "rate-limit",
  );
  mode = "safety";
  await assert.rejects(
    provider.submit(req()),
    (err: unknown) => err instanceof CreativeImageError && err.reason === "user-error",
  );
  mode = "no-image";
  await assert.rejects(
    provider.submit(req()),
    (err: unknown) => err instanceof CreativeImageError && err.reason === "invalid-output",
  );
});

test("multi-image provider exposes both catalogs and routes each model to its owning provider", async () => {
  const hits: string[] = [];
  const openai = createOpenAiImageProvider({
    credentials: () => "sk-open",
    baseUrl: "https://openai.test",
    fetch: async (input) => {
      hits.push(String(input));
      return new Response(JSON.stringify({ data: [{ b64_json: toBase64(tinyPng(1024, 1024)) }] }), {
        headers: { "content-type": "application/json" },
      });
    },
  });
  const gemini = createGeminiImageProvider({
    credentials: () => "gm-key",
    baseUrl: "https://gemini.test",
    fetch: async (input) => {
      hits.push(String(input));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ inlineData: { mimeType: "image/png", data: toBase64(tinyPng(16, 16)) } }],
              },
              finishReason: "STOP",
            },
          ],
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });
  const multi = createMultiImageProvider([openai, gemini]);
  assert.deepEqual(Object.keys(multi.models), [
    ...Object.keys(OPENAI_IMAGE_MODELS),
    ...Object.keys(GEMINI_IMAGE_MODELS),
  ]);

  const openPrepared = multi.prepare({
    kind: "generate",
    role: "room",
    model: "gpt-image-2.6-sunburst",
    prompt: "Castle",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
  });
  await multi.submit(openPrepared);

  const gemPrepared = multi.prepare({
    kind: "generate",
    role: "room",
    model: "gemini-3.1-flash-image",
    prompt: "Castle",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
  });
  await multi.submit(gemPrepared);

  assert.deepEqual(hits, [
    "https://openai.test/v1/images/generations",
    "https://gemini.test/v1beta/models/gemini-3.1-flash-image:generateContent",
  ]);

  // Cross-provider busy check: while OpenAI is in flight, Gemini submit refuses busy.
  let release!: () => void;
  const heldOpenAi = createOpenAiImageProvider({
    credentials: () => "sk-open",
    baseUrl: "https://openai.test",
    fetch: () =>
      new Promise<Response>((resolve) => {
        release = () =>
          resolve(
            new Response(JSON.stringify({ data: [{ b64_json: toBase64(tinyPng(1024, 1024)) }] }), {
              headers: { "content-type": "application/json" },
            }),
          );
      }),
  });
  const busyMulti = createMultiImageProvider([heldOpenAi, gemini]);
  const p1 = busyMulti.prepare({
    kind: "generate",
    role: "room",
    model: "gpt-image-2.6-sunburst",
    prompt: "Keep",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
  });
  const p2 = busyMulti.prepare({
    kind: "generate",
    role: "room",
    model: "gemini-3.1-flash-image",
    prompt: "Tower",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
  });
  const inflight = busyMulti.submit(p1);
  await assert.rejects(
    busyMulti.submit(p2),
    (err: unknown) => err instanceof CreativeImageError && err.reason === "busy",
  );
  release();
  await inflight;
});

test("Gemini image provider enforces its 14 MiB reference ceiling locally before fetch", () => {
  let called = false;
  const provider = createGeminiImageProvider({
    credentials: () => "gm-key",
    baseUrl: "https://example.test",
    fetch: async () => {
      called = true;
      return new Response("{}");
    },
  });
  assert.equal(GEMINI_IMAGE_LIMITS.maxInputBytesTotal, 14 * 1024 * 1024);
  const large = new Uint8Array(5 * 1024 * 1024);
  large.set(tinyPng(4, 4), 0);
  const makeRef = (id: string) => ({
    identity: { id, incarnation: "run", revision: 0 },
    roles: ["style"],
    bytes: large,
  });
  // Three 5 MiB references (15 MiB raw -> ~20 MiB base64) stay under OpenAI's 16 MiB cap
  // but exceed Gemini's 14 MiB inline cap and are rejected before any request is sent.
  assert.throws(
    () =>
      provider.prepare({
        kind: "generate",
        role: "room",
        model: "gemini-3.1-flash-image",
        prompt: "Moonlit bridge",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        references: [makeRef("r1"), makeRef("r2"), makeRef("r3")],
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "oversize",
  );
  assert.equal(called, false);
});

test("Gemini HTTP 200 with rejected extra images still settles full reported spend ($0.07758) in creativeGeneration", async () => {
  const { createCreativeGeneration } = await import("../src/studio/creative/creativeGeneration.ts");
  const { beginProviderBudget, trackImageSpend } = await import("../src/agent/providerBudget.ts");
  const { imageReportedSpend } = await import("../src/studio/creative/imageSpend.ts");

  const pngA = tinyPng(12, 8);
  const pngB = tinyPng(12, 8);
  const provider = createGeminiImageProvider({
    credentials: () => "gm-spend-secret",
    baseUrl: "https://example.test",
    fetch: async () =>
      new Response(
        JSON.stringify({
          responseId: "resp-two-pngs",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  { inlineData: { mimeType: "image/png", data: toBase64(pngA) } },
                  { inlineData: { mimeType: "image/png", data: toBase64(pngB) } },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 120,
            candidatesTokenCount: 1290,
            thoughtsTokenCount: 40,
            totalTokenCount: 1450,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 120 }],
            candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1290 }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });

  const account = beginProviderBudget(5);
  const controller = createCreativeGeneration({
    provider,
    host: {
      context: async () => ({
        workspaceId: "ws-gemini-spend",
        closed: false,
        busy: false,
        lifetime: "life-1",
        generation: 1,
        revision: "rev-1",
        authoring: "auth-1",
        draftRevision: 0,
        workspaceVersion: 0,
      }),
      sources: () => [],
      board: () => [],
      material: async () => null,
      raster: async () => null,
      hasCredential: () => true,
      openSettings: () => {},
      startRequest(summary) {
        const settle = trackImageSpend(account);
        return (offer, usage = offer?.usage) => {
          const spend = imageReportedSpend(summary.model, usage);
          const budget = settle(spend.incomplete ? null : spend.amount, spend.amount);
          return {
            ...spend,
            amount: account.spent,
            incomplete: account.usageIncomplete,
            budget,
          };
        };
      },
      stageGenerated: async () => {
        throw new Error("should not stage a rejected multi-image response");
      },
    },
  });

  await controller.prepareReview({
    kind: "generate",
    role: "room",
    model: "gemini-3.1-flash-image",
    prompt: "Two lanterns",
    size: "1024x1024",
    quality: "medium",
    background: "opaque",
  });
  await controller.submit();

  assert.equal(controller.phase, "compose");
  assert.equal(controller.failure?.reason, "invalid-output");
  assert.ok(
    Math.abs((controller.spend?.amount ?? 0) - 0.07758) < 1e-9,
    `expected $0.07758 reported spend, got ${controller.spend?.amount}`,
  );
  assert.equal(controller.spend?.incomplete, false);
  assert.ok(Math.abs(account.spent - 0.07758) < 1e-9);
  assert.equal(account.usageIncomplete, false);
  controller.dispose();
});

test("Nano Banana 3 supports transparent RGBA PNGs, thinking tiers, and rejects non-PNG transparent replies with usage", async () => {
  const calls: Record<string, unknown>[] = [];
  let replyMime = "image/png";
  let replyBytes: Uint8Array = tinyPng(16, 16);
  const provider = createGeminiImageProvider({
    credentials: () => "gm-nb3-key",
    baseUrl: "https://example.test",
    fetch: async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          responseId: "resp-nb3",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    inlineData: {
                      mimeType: replyMime,
                      data: Buffer.from(replyBytes).toString("base64"),
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 200,
            candidatesTokenCount: 1120,
            thoughtsTokenCount: 100,
            totalTokenCount: 1420,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 200 }],
            candidatesTokensDetails: [{ modality: "IMAGE", tokenCount: 1120 }],
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  // Low quality + transparent background -> 1K, MINIMAL thinking, TRANSPARENT background, PNG output.
  const lowPrepared = provider.prepare({
    kind: "generate",
    role: "character",
    model: "gemini-nano-banana-3",
    prompt: "A tiny pixel-art lantern cel",
    size: "1024x1024",
    quality: "low",
    background: "transparent",
  });
  assert.equal(lowPrepared.summary.outputFormat, "png");
  const lowOffer = await provider.submit(lowPrepared);
  assert.equal(lowOffer.transparent, true);
  assert.equal(lowOffer.format, "png");
  assert.deepEqual(calls[0]?.["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "1:1", imageSize: "1K", background: "TRANSPARENT" },
    thinkingConfig: { thinkingLevel: "MINIMAL" },
  });

  // High quality + opaque background -> 2K, HIGH thinking, OPAQUE background.
  const highPrepared = provider.prepare({
    kind: "generate",
    role: "room",
    model: "gemini-nano-banana-3",
    prompt: "A moonlit tavern hall",
    size: "1536x1024",
    quality: "high",
    background: "opaque",
  });
  assert.equal(highPrepared.summary.outputFormat, "image");
  const highOffer = await provider.submit(highPrepared);
  assert.equal(highOffer.transparent, false);
  assert.deepEqual(calls[1]?.["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "3:2", imageSize: "2K", background: "OPAQUE" },
    thinkingConfig: { thinkingLevel: "HIGH" },
  });

  // If the server ignores TRANSPARENT and sends JPEG, reject as invalid-output while keeping usage receipt.
  replyMime = "image/jpeg";
  replyBytes = tinyJpeg();
  const badTransparent = provider.prepare({
    kind: "generate",
    role: "object",
    model: "gemini-nano-banana-3",
    prompt: "A brass key",
    size: "1024x1024",
    quality: "medium",
    background: "transparent",
  });
  await assert.rejects(provider.submit(badTransparent), (err: unknown) => {
    assert.ok(err instanceof CreativeImageError);
    assert.equal(err.reason, "invalid-output");
    assert.equal(err.code, "format");
    assert.equal(err.usage?.outputImageTokens, 1120);
    assert.equal(err.requestId, "resp-nb3");
    return true;
  });
  assert.deepEqual(calls[2]?.["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { aspectRatio: "1:1", imageSize: "1K", background: "TRANSPARENT" },
    thinkingConfig: { thinkingLevel: "MEDIUM" },
  });
});

test("Nano Banana 3 supports hard mask-based editing with BASE_IMAGE and MASK metadata and validates mask bounds", async () => {
  const basePng = encodePngGrayscale1(512, 512, new Uint8Array(512 * 512).fill(1));
  const maskPng = buildBinarySelectionMaskPng(512, 512, { x: 64, y: 64, width: 128, height: 128 });
  const refPng = tinyPng(8, 8);
  const sentBodies: Record<string, unknown>[] = [];
  const provider = createGeminiImageProvider({
    credentials: () => "gm-mask-key",
    baseUrl: "https://example.test",
    fetch: async (_url, init) => {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          responseId: "resp-mask",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: Buffer.from(basePng).toString("base64"),
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 500,
            candidatesTokenCount: 1120,
            thoughtsTokenCount: 50,
            totalTokenCount: 1670,
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  const prepared = provider.prepare({
    kind: "edit",
    role: "room",
    model: "gemini-nano-banana-3",
    prompt: "Replace the wooden door with an iron gate",
    size: "1536x1024",
    quality: "medium",
    background: "opaque",
    asset: {
      identity: { id: "base", incarnation: "run", revision: 1 },
      roles: ["exact-source"],
      bytes: basePng,
    },
    references: [
      {
        identity: { id: "ref", incarnation: "run", revision: 1 },
        roles: ["style"],
        bytes: refPng,
      },
    ],
    mask: { bytes: maskPng },
  });
  assert.equal(prepared.summary.mask?.width, 512);
  assert.equal(prepared.summary.mask?.height, 512);
  assert.equal(prepared.summary.mask?.byteLength, maskPng.length);
  assert.equal(prepared.summary.totalInputBytes, basePng.length + refPng.length + maskPng.length);

  const offer = await provider.submit(prepared);
  assert.equal(offer.width, 512);
  assert.equal(offer.height, 512);

  const body = sentBodies[0]!;
  const parts = (body["contents"] as { parts: Record<string, unknown>[] }[])[0]!.parts;
  assert.equal(parts.length, 4);
  assert.deepEqual(parts[0]?.["imageMetadata"], { referenceType: "BASE_IMAGE" });
  assert.deepEqual(parts[1]?.["imageMetadata"], { referenceType: "MASK" });
  assert.equal((parts[1]?.["inlineData"] as Record<string, unknown>)?.["mimeType"], "image/png");
  assert.equal(parts[2]?.["imageMetadata"], undefined);
  assert.equal(parts[3]?.["text"], "Replace the wooden door with an iron gate");
  // Masked edits omit aspectRatio so Nano Banana 3 preserves base_image alignment.
  assert.deepEqual(body["generationConfig"], {
    responseModalities: ["IMAGE"],
    imageConfig: { imageSize: "1K", background: "OPAQUE" },
    thinkingConfig: { thinkingLevel: "MEDIUM" },
  });

  // Valid 2K (2048x2048) base + 1-bit binary mask fits comfortably inside upload limits.
  const base2k = encodePngGrayscale1(2048, 2048, new Uint8Array(2048 * 2048).fill(1));
  const mask2k = buildBinarySelectionMaskPng(2048, 2048, { x: 0, y: 0, width: 1, height: 1 });
  const prepared2k = provider.prepare({
    kind: "edit",
    role: "room",
    model: "gemini-nano-banana-3",
    prompt: "Touch up one corner",
    size: "1024x1024",
    quality: "high",
    background: "opaque",
    asset: { identity: { id: "b2k", incarnation: "r", revision: 1 }, roles: [], bytes: base2k },
    mask: { bytes: mask2k },
  });
  assert.equal(prepared2k.summary.mask?.width, 2048);

  // Helper to build a deflated 8-bit grayscale PNG (compressed IDAT) to exercise Huffman inflate.
  const deflatedGrayPng = (w: number, h: number, fillByte: number): Uint8Array => {
    const raw = new Uint8Array((w + 1) * h);
    for (let y = 0; y < h; y++) raw.fill(fillByte, y * (w + 1) + 1, (y + 1) * (w + 1));
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, w);
    dv.setUint32(4, h);
    ihdr[8] = 8;
    ihdr[9] = 0;
    const chunkOf = (tag: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      new DataView(out.buffer).setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
      out.set(data, 8);
      return out;
    };
    const parts = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunkOf("IHDR", ihdr),
      chunkOf("IDAT", new Uint8Array(deflateSync(raw))),
      chunkOf("IEND", new Uint8Array(0)),
    ];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  };

  // Rejects JPEG mask, mismatched dims, undersized (160x160), oversized (4096x4096), >8:1, and all-black masks.
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: basePng },
        mask: { bytes: tinyJpeg() },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "mask-format",
  );
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: basePng },
        mask: { bytes: tinyPng(8, 8) },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "mask-dimensions",
  );
  const small160 = encodePngGrayscale1(160, 160, new Uint8Array(160 * 160).fill(1));
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: small160 },
        mask: { bytes: small160 },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "mask-base-size",
  );
  const big4k = encodePngGrayscale1(4096, 4096, new Uint8Array(4096 * 4096).fill(1));
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: big4k },
        mask: { bytes: big4k },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "mask-base-size",
  );
  const wideStrip = encodePngGrayscale1(2000, 200, new Uint8Array(2000 * 200).fill(1));
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: {
          identity: { id: "b", incarnation: "r", revision: 1 },
          roles: [],
          bytes: wideStrip,
        },
        mask: { bytes: wideStrip },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "aspect-ratio",
  );
  // All-black stored 1-bit mask and all-black deflated 8-bit mask both refuse locally as mask-empty.
  for (const emptyMask of [
    encodePngGrayscale1(512, 512, new Uint8Array(512 * 512)),
    deflatedGrayPng(512, 512, 0),
  ]) {
    assert.throws(
      () =>
        provider.prepare({
          kind: "edit",
          role: "room",
          model: "gemini-nano-banana-3",
          prompt: "Edit",
          size: "1024x1024",
          quality: "low",
          background: "opaque",
          asset: {
            identity: { id: "b", incarnation: "r", revision: 1 },
            roles: [],
            bytes: basePng,
          },
          mask: { bytes: emptyMask },
        }),
      (err: unknown) =>
        err instanceof CreativeImageError &&
        err.reason === "invalid-request" &&
        err.code === "mask-empty",
    );
  }

  // Adam7-interlaced 8-bit grayscale PNG masks are supported (accepted with >=1 white pixel, rejected when all-black).
  const adam7GrayPng = (w: number, h: number, whitePixel: boolean): Uint8Array => {
    const x0 = [0, 4, 0, 2, 0, 1, 0];
    const dx = [8, 8, 4, 4, 2, 2, 1];
    const y0 = [0, 0, 4, 0, 2, 0, 1];
    const dy = [8, 8, 8, 4, 4, 2, 2];
    const passBufs: Uint8Array[] = [];
    for (let p = 0; p < 7; p++) {
      const pw = Math.ceil((w - x0[p]!) / dx[p]!);
      const ph = Math.ceil((h - y0[p]!) / dy[p]!);
      const buf = new Uint8Array((pw + 1) * ph);
      if (whitePixel && p === 6) buf[1] = 255; // single white pixel in pass 7
      passBufs.push(buf);
    }
    const raw = new Uint8Array(passBufs.reduce((n, b) => n + b.length, 0));
    let off = 0;
    for (const b of passBufs) {
      raw.set(b, off);
      off += b.length;
    }
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, w);
    dv.setUint32(4, h);
    ihdr[8] = 8;
    ihdr[9] = 0;
    ihdr[12] = 1; // Adam7 interlace
    const chunkOf = (tag: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      new DataView(out.buffer).setUint32(0, data.length);
      for (let i = 0; i < 4; i++) out[4 + i] = tag.charCodeAt(i);
      out.set(data, 8);
      return out;
    };
    const parts = [
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunkOf("IHDR", ihdr),
      chunkOf("IDAT", new Uint8Array(deflateSync(raw))),
      chunkOf("IEND", new Uint8Array(0)),
    ];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  };
  const interlacedValid = provider.prepare({
    kind: "edit",
    role: "room",
    model: "gemini-nano-banana-3",
    prompt: "Edit interlaced",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
    asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: basePng },
    mask: { bytes: adam7GrayPng(512, 512, true) },
  });
  assert.equal(interlacedValid.summary.mask?.width, 512);
  assert.throws(
    () =>
      provider.prepare({
        kind: "edit",
        role: "room",
        model: "gemini-nano-banana-3",
        prompt: "Edit interlaced empty",
        size: "1024x1024",
        quality: "low",
        background: "opaque",
        asset: { identity: { id: "b", incarnation: "r", revision: 1 }, roles: [], bytes: basePng },
        mask: { bytes: adam7GrayPng(512, 512, false) },
      }),
    (err: unknown) =>
      err instanceof CreativeImageError &&
      err.reason === "invalid-request" &&
      err.code === "mask-empty",
  );
});

test("creativeGeneration masked edit on Nano Banana 3 sends the binary 1-bit PNG mask matching the review hash", async () => {
  const basePixels = new Uint8Array(512 * 512 * 4);
  for (let i = 0; i < basePixels.length; i += 4) basePixels.set([20, 40, 60, 255], i);
  const basePng = encodePngGrayscale1(512, 512, new Uint8Array(512 * 512).fill(1));
  const baseHash = sha256Hex(basePng);
  const identity = { id: "src-1", incarnation: "run", revision: 1 };
  const record = {
    format: "agi.creative-source" as const,
    version: 1 as const,
    identity,
    encoded: { hash: baseHash, byteLength: basePng.length, mime: "image/png" },
    availability: "original" as const,
    normalized: {
      blob: { hash: baseHash, byteLength: basePixels.length, mime: "application/octet-stream" },
      format: "rgba8-srgb-unpremultiplied-v1" as const,
      width: 512,
      height: 512,
    },
    origin: { kind: "import" as const, title: "Courtyard" },
  };
  let sentBody: Record<string, unknown> | undefined;

  const provider = createGeminiImageProvider({
    credentials: () => "gm-edit-key",
    baseUrl: "https://example.test",
    fetch: async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          responseId: "resp-edit",
          candidates: [
            {
              content: {
                role: "model",
                parts: [
                  {
                    inlineData: {
                      mimeType: "image/png",
                      data: Buffer.from(basePng).toString("base64"),
                    },
                  },
                ],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 400,
            candidatesTokenCount: 1120,
            thoughtsTokenCount: 20,
            totalTokenCount: 1540,
          },
        }),
        { headers: { "content-type": "application/json" } },
      );
    },
  });

  const { createCreativeGeneration } = await import("../src/studio/creative/creativeGeneration.ts");
  const controller = createCreativeGeneration({
    provider,
    host: {
      context: async () => ({
        workspaceId: "ws-nb3-mask",
        closed: false,
        busy: false,
        lifetime: "life-1",
        generation: 1,
        revision: "rev-1",
        authoring: "auth-1",
        draftRevision: 0,
        workspaceVersion: 0,
      }),
      sources: () => [record],
      board: () => [],
      material: async () => ({ record, encoded: basePng }),
      raster: async () => ({ record, pixels: basePixels }),
      hasCredential: () => true,
      openSettings: () => {},
      stageGenerated: async () => {
        throw new Error("not staging in this unit test");
      },
      stageComposite: async () => record,
    },
  });
  assert.equal(controller.supportsEdit, true);

  const rect = { x: 32, y: 32, width: 64, height: 64 };
  const expectedMask = buildBinarySelectionMaskPng(512, 512, rect);
  await controller.prepareReview({
    kind: "edit",
    role: "room",
    model: "gemini-nano-banana-3",
    prompt: "Add a glowing torch",
    size: "1024x1024",
    quality: "low",
    background: "opaque",
    asset: identity,
    selection: rect,
  });
  assert.equal(controller.phase, "review");
  assert.equal(controller.review?.selection?.mask.hash, sha256Hex(expectedMask));

  await controller.submit();
  assert.equal(controller.phase, "offer");
  const parts = (sentBody?.["contents"] as { parts: Record<string, unknown>[] }[])[0]!.parts;
  const maskInline = parts[1]?.["inlineData"] as { mimeType: string; data: string };
  assert.deepEqual(parts[0]?.["imageMetadata"], { referenceType: "BASE_IMAGE" });
  assert.deepEqual(parts[1]?.["imageMetadata"], { referenceType: "MASK" });
  assert.equal(maskInline.mimeType, "image/png");
  assert.deepEqual(new Uint8Array(Buffer.from(maskInline.data, "base64")), expectedMask);
  controller.dispose();
});
