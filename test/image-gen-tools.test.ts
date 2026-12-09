import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentSessionState } from "../src/agent/agentState.ts";
import {
  AGENT_TOOLS,
  ASK_TOOLS,
  AUTHORING_TOOL_NAMES,
  executeAgentToolAsync,
  IMAGE_GEN_TOOL_NAMES,
  toolCatalogWithImageGen,
  withImageGen,
  type AgentImageGenerateRequest,
  type AgentImageGenerator,
} from "../src/agent/tools.ts";
import { createGenesisPrompt, imageGenerationPromptNote } from "../src/agent/prompt.ts";
import { installBoilerplateSeed } from "../src/agent/baseTemplate.ts";
import { parseView } from "../src/view/view.ts";

function solidRgba(width: number, height: number, r: number, g: number, b: number, a = 255) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) rgba.set([r, g, b, a], i * 4);
  return rgba;
}

function fakeRoomGenerator(opts?: { failDepth?: boolean }): {
  generator: AgentImageGenerator;
  calls: AgentImageGenerateRequest[];
} {
  const calls: AgentImageGenerateRequest[] = [];
  const generator: AgentImageGenerator = {
    provider: "gemini",
    model: "gemini-nano-banana-3",
    supportsTransparency: true,
    async generate(request) {
      calls.push(request);
      if (request.kind === "variation") {
        if (opts?.failDepth) return { ok: false, error: "Depth model busy" };
        // Synthetic 320x168 depth map: sky black, floor gradient, standing pillar at x=120..180 y=20..140
        const w = 320;
        const h = 168;
        const rgba = new Uint8Array(w * h * 4);
        for (let y = 0; y < h; y++) {
          const floor = y < 60 ? 0 : Math.round(50 + ((y - 60) / (h - 61)) * 160);
          for (let x = 0; x < w; x++) {
            const isPillar = x >= 120 && x <= 180 && y >= 20 && y <= 140;
            const d = isPillar ? 185 : floor;
            rgba.set([d, d, d, 255], (y * w + x) * 4);
          }
        }
        return {
          ok: true,
          image: {
            width: w,
            height: h,
            rgba,
            encodedBytes: Uint8Array.of(9, 8, 7),
            mime: "image/png",
          },
        };
      }
      // Visual room: blue sky top half, green floor bottom half, red pillar
      const w = 320;
      const h = 168;
      const rgba = solidRgba(w, h, 0, 0, 170);
      for (let y = 60; y < h; y++)
        for (let x = 0; x < w; x++) rgba.set([0, 170, 0, 255], (y * w + x) * 4);
      for (let y = 20; y <= 140; y++)
        for (let x = 120; x <= 180; x++) rgba.set([170, 0, 0, 255], (y * w + x) * 4);
      return {
        ok: true,
        image: {
          width: w,
          height: h,
          rgba,
          encodedBytes: Uint8Array.of(1, 2, 3),
          mime: "image/png",
        },
      };
    },
  };
  return { generator, calls };
}

function fakeCelSheetGenerator(): AgentImageGenerator {
  return {
    provider: "gemini",
    model: "gemini-nano-banana-3",
    supportsTransparency: true,
    async generate() {
      // 4 separated opaque cyan/white cels on transparent alpha canvas (160x40)
      const w = 160;
      const h = 40;
      const rgba = new Uint8Array(w * h * 4);
      for (let frame = 0; frame < 4; frame++) {
        const left = 8 + frame * 38;
        for (let y = 6; y < 34; y++) {
          for (let x = left; x < left + 16; x++) {
            const color = y < 14 ? [255, 85, 255, 255] : [0, 170, 170, 255];
            rgba.set(color, (y * w + x) * 4);
          }
        }
      }
      return {
        ok: true,
        image: {
          width: w,
          height: h,
          rgba,
          encodedBytes: Uint8Array.of(4, 5, 6),
          mime: "image/png",
        },
      };
    },
  };
}

test("withImageGen gates image generation tools cleanly and keeps them out of Ask mode", () => {
  for (const name of IMAGE_GEN_TOOL_NAMES) {
    assert.ok(AUTHORING_TOOL_NAMES.includes(name), `${name} in AUTHORING_TOOL_NAMES`);
    assert.ok(!ASK_TOOLS.includes(name), `${name} excluded from ASK_TOOLS`);
  }
  const disabled = withImageGen(AUTHORING_TOOL_NAMES, false);
  for (const name of IMAGE_GEN_TOOL_NAMES) assert.ok(!disabled.includes(name));
  assert.deepEqual(withImageGen(AUTHORING_TOOL_NAMES, true), AUTHORING_TOOL_NAMES);
});

test("generate_picture_art compiles visual + depth priority, reports writtenResources and supports follow-up edit_source", async () => {
  const session = createAgentSessionState();
  const { generator, calls } = fakeRoomGenerator();
  const result = await executeAgentToolAsync(
    session,
    "generate_picture_art",
    {
      room: 1,
      prompt: "A red stone pillar standing in a green meadow under blue sky",
      includePriority: true,
      quality: "medium",
      priorityBase: null,
    },
    { allowedTools: AUTHORING_TOOL_NAMES, imageGenerator: generator },
  );
  assert.equal(result.success, true, result.error);
  assert.equal(calls.length, 2, "runs visual + conditioned depth pass");
  assert.equal(calls[0]!.kind, "generate");
  assert.equal(calls[1]!.kind, "variation");
  assert.deepEqual(calls[1]!.sourceImage?.bytes, Uint8Array.of(1, 2, 3));
  assert.deepEqual(result.details?.["writtenResources"], [{ kind: "picture", num: 1 }]);
  assert.equal(session.pictureRounds.get(1), 1);
  assert.ok(session.container.getResource("picture", 1));
  assert.ok(typeof result.details?.["revision"] === "string");
  assert.equal(result.images?.length, 1);
  const occluders = result.details?.["occluders"] as { priority: number }[];
  assert.ok(occluders.length >= 1 && occluders[0]!.priority >= 12);

  // Agent can immediately refine the generated picture with edit_source using its returned revision.
  const edit = await executeAgentToolAsync(
    session,
    "edit_source",
    {
      kind: "picture",
      num: 1,
      expectedRevision: String(result.details?.["revision"]),
      edits: [{ find: "\nend", replace: "\nvis off\npri 2\nline 75,150 85,150\nend" }],
    },
    { allowedTools: AUTHORING_TOOL_NAMES },
  );
  assert.equal(edit.success, true, edit.error);
});

test("generate_picture_art degrades gracefully to visual-only when the depth pass fails", async () => {
  const session = createAgentSessionState();
  const { generator } = fakeRoomGenerator({ failDepth: true });
  const result = await executeAgentToolAsync(
    session,
    "generate_picture_art",
    {
      room: 2,
      prompt: "A forest clearing",
      includePriority: true,
      quality: "low",
      priorityBase: null,
    },
    { allowedTools: AUTHORING_TOOL_NAMES, imageGenerator: generator },
  );
  assert.equal(result.success, true, result.error);
  assert.ok(session.container.getResource("picture", 2));
  assert.match(String(result.message), /Priority pass failed/i);
});

test("generate_view_art slices 4-frame strip, mirrors loop 1, syncs sources.views and preserves other loops", async () => {
  const session = createAgentSessionState();
  const generator = fakeCelSheetGenerator();
  const first = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      num: 0,
      prompt: "Cyberpunk hero walking right",
      cels: 4,
      height: 28,
      loop: 0,
      replace: true,
      mirrorOppositeLoop: true,
      transparent: true,
      quality: "medium",
    },
    { allowedTools: AUTHORING_TOOL_NAMES, imageGenerator: generator },
  );
  assert.equal(first.success, true, first.error);
  assert.deepEqual(first.details?.["writtenResources"], [{ kind: "view", num: 0 }]);
  assert.equal(first.details?.["celCount"], 4);
  assert.equal(first.details?.["loops"], 2);
  assert.equal(first.images?.length, 1);

  // Verify sources.views stays synchronized (required by Create-mode openToolState().finish()).
  const spec = session.sources.views.get(0);
  assert.ok(spec, "sources.views must hold BuildViewInput");
  assert.equal(spec.loops.length, 2);
  assert.equal(spec.loops[0]!.cels?.length, 4);
  assert.equal(spec.loops[1]!.mirrorLoop, 0);

  // Add loop 2 with replace=false and verify loops 0 and 1 are preserved.
  const second = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      num: 0,
      prompt: "Cyberpunk hero walking toward camera",
      cels: 4,
      height: 28,
      loop: 2,
      replace: false,
      mirrorOppositeLoop: false,
      transparent: true,
      quality: "medium",
    },
    { allowedTools: AUTHORING_TOOL_NAMES, imageGenerator: generator },
  );
  assert.equal(second.success, true, second.error);
  const parsed = parseView(session.container.getResource("view", 0)!, session.profile);
  assert.equal(parsed.loops.length, 3);
  assert.equal(parsed.loops[0]!.cels.length, 4);
  assert.equal(parsed.loops[1]!.cels.length, 4);
  assert.equal(parsed.loops[2]!.cels.length, 4);

  // loop: 1 with mirrorOppositeLoop: true flips loop 0 and mirrors loop 1 from loop 0 (no forward mirror crash!).
  const leftFirst = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      num: 1,
      prompt: "Cyberpunk hero walking left",
      cels: 4,
      height: 28,
      loop: 1,
      replace: true,
      mirrorOppositeLoop: true,
      transparent: true,
      quality: "medium",
    },
    { allowedTools: AUTHORING_TOOL_NAMES, imageGenerator: generator },
  );
  assert.equal(leftFirst.success, true, leftFirst.error);
  const leftSpec = session.sources.views.get(1);
  assert.ok(leftSpec);
  assert.equal(leftSpec.loops.length, 2);
  assert.equal(leftSpec.loops[1]!.mirrorLoop, 0);
  assert.equal(leftSpec.loops[0]!.cels?.length, 4);
});

test("image generation tools refuse in Ask mode and when no imageGenerator is configured", async () => {
  const session = createAgentSessionState();
  const { generator } = fakeRoomGenerator();
  const askRes = await executeAgentToolAsync(
    session,
    "generate_picture_art",
    { room: 1, prompt: "Room", includePriority: false, quality: null, priorityBase: null },
    { allowedTools: AGENT_TOOLS.map((t) => t.name), readOnly: true, imageGenerator: generator },
  );
  assert.equal(askRes.success, false);
  assert.match(askRes.error ?? "", /read-only/i);

  const missingRes = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      num: 0,
      prompt: "Hero",
      cels: 1,
      height: null,
      loop: 0,
      replace: true,
      mirrorOppositeLoop: false,
      transparent: true,
      quality: null,
    },
    { allowedTools: AUTHORING_TOOL_NAMES },
  );
  assert.equal(missingRes.success, false);
  assert.match(missingRes.error ?? "", /not configured/i);
});

test("toolCatalogWithImageGen and Genesis prompt expose image generation only when configured", () => {
  const withoutImg = toolCatalogWithImageGen(AGENT_TOOLS, false);
  const withImg = toolCatalogWithImageGen(AGENT_TOOLS, true);
  for (const name of IMAGE_GEN_TOOL_NAMES) {
    assert.equal(
      withoutImg.some((t) => t.name === name),
      false,
    );
    assert.equal(
      withImg.some((t) => t.name === name),
      true,
    );
  }
  const seed = installBoilerplateSeed(createAgentSessionState());
  const promptOff = createGenesisPrompt("A forest adventure", seed, null);
  const promptOn = createGenesisPrompt("A forest adventure", seed, "Nano Banana 3");
  assert.equal(imageGenerationPromptNote(null), "");
  assert.doesNotMatch(promptOff, /Image generation is configured/);
  assert.match(promptOn, /Image generation is configured for this session \(Nano Banana 3\)/);
  assert.match(promptOn, /generate_picture_art/);
  assert.match(promptOn, /generate_view_art/);
});
