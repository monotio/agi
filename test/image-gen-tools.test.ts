import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentSessionState, type AgentSessionState } from "../src/agent/agentState.ts";
import {
  AGENT_TOOLS,
  ASK_TOOLS,
  AUTHORING_TOOL_NAMES,
  executeAgentTool,
  executeAgentToolAsync,
  IMAGE_GEN_TOOL_NAMES,
  toolCatalogWithImageGen,
  withImageGen,
  type AgentImageGenerateRequest,
  type AgentImageGenerator,
} from "../src/agent/tools.ts";
import { createGenesisPrompt, imageGenerationPromptNote } from "../src/agent/prompt.ts";
import { installBoilerplateSeed } from "../src/agent/baseTemplate.ts";
import { playtestRoom } from "../src/agent/playtest.ts";
import { captureAgentWorkspace } from "../src/authoring/projectAgentCandidate.ts";
import { readProjectDocuments } from "../src/authoring/projectDocuments.ts";
import { ProjectDraft } from "../src/authoring/projectDraft.ts";
import { buildView, parseView, type BuildViewInput } from "../src/view/view.ts";
import { openViewDocument } from "../src/view/viewDocument.ts";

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
  assert.match(
    result.message ?? "",
    /# Priority and control plane[\s\S]*\bend\b/,
    "response message includes the priority source tail for immediate edit_source follow-ups",
  );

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
  assert.deepEqual(first.details?.["updatedLoops"], [0, 1]);
  assert.match(first.message ?? "", /loops 0–1 have 4 cels each/);

  // Verify sources.views stays synchronized (required by Create-mode openToolState().finish()).
  const spec = session.sources.views.get(0);
  assert.ok(spec, "sources.views must hold BuildViewInput");
  assert.equal(spec.loops.length, 2);
  assert.equal(spec.loops[0]!.cels?.length, 4);
  assert.deepEqual(
    spec.loops[0]!.cels?.map(({ width, height }) => [width, height]),
    Array.from({ length: 4 }, () => [8, 28]),
    "native pixels are twice as wide as the square source pixels",
  );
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
  assert.deepEqual(second.details?.["updatedLoops"], [2]);
  assert.match(second.message ?? "", /loop 2 has 4 cels/);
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
  assert.deepEqual(leftFirst.details?.["updatedLoops"], [0, 1]);
  assert.match(leftFirst.message ?? "", /loops 0–1 have 4 cels each/);
  const leftSpec = session.sources.views.get(1);
  assert.ok(leftSpec);
  assert.equal(leftSpec.loops.length, 2);
  assert.equal(leftSpec.loops[1]!.mirrorLoop, 0);
  assert.equal(leftSpec.loops[0]!.cels?.length, 4);
});

function fourDirectionSheet(options?: { omitBackCel?: boolean; crossBoundary?: boolean }) {
  const width = 192;
  const height = 192;
  // An opaque model's key colour, deliberately close to the hat's EGA colour.
  const rgba = solidRgba(width, height, 215, 72, 72);
  const paint = (left: number, top: number, w: number, h: number, colour: number[]) => {
    for (let y = top; y < top + h; y++)
      for (let x = left; x < left + w; x++) rgba.set(colour, (y * width + x) * 4);
  };
  for (const [row, colour] of [
    [170, 170, 170, 255],
    [0, 170, 0, 255],
    [0, 0, 170, 255],
  ].entries()) {
    for (let col = 0; col < 3; col++) {
      if (row === 2 && col === 2 && options?.omitBackCel) continue;
      const x = col * 64;
      const y = row * 64;
      const halfWidth = row === 0 ? (col === 1 ? 20 : 16) : row === 1 ? 12 : 8;
      const top = 16 + 4 * col + 4 * row;
      paint(x + 32 - halfWidth, y + top, halfWidth * 2, 56 - top, colour);
      paint(x + 32 - halfWidth, y + top, halfWidth, 4, [255, 85, 85, 255]);
      paint(x + 2, y + 2, 1, 1, [255, 255, 255, 255]);
    }
  }
  if (options?.crossBoundary) paint(42, 24, 42, 4, [255, 255, 255, 255]);
  return { width, height, rgba, encodedBytes: Uint8Array.of(4, 5, 6), mime: "image/png" };
}

const walkerArgs = {
  num: 7,
  prompt: "A courier carrying a blue satchel",
  layout: "four_direction",
  cels: 3,
  height: 20,
  loop: null,
  replace: false,
  mirrorOppositeLoop: false,
  transparent: true,
};

test("a strip mirror outside loops 0 and 1 is rejected before image generation and can be retried", async () => {
  const session = existingWalker();
  const before = session.container.getResource("view", 7)!.slice();
  const source = session.sources.views.get(7);
  const generator = fakeCelSheetGenerator();
  const calls: AgentImageGenerateRequest[] = [];
  const deps = {
    allowedTools: AUTHORING_TOOL_NAMES,
    imageGenerator: {
      ...generator,
      async generate(request: AgentImageGenerateRequest) {
        calls.push(request);
        return generator.generate(request);
      },
    },
  };
  const args = { ...walkerArgs, layout: "strip", cels: 4, height: null, loop: 2 };
  const rejected = await executeAgentToolAsync(
    session,
    "generate_view_art",
    { ...args, mirrorOppositeLoop: true },
    deps,
  );
  assert.equal(calls.length, 0);
  assert.equal(rejected.success, false);
  assert.match(rejected.error ?? "", /mirrorOppositeLoop.*loop 0 or 1/);
  assert.deepEqual(session.container.getResource("view", 7), before);
  assert.equal(session.sources.views.get(7), source);

  const retry = await executeAgentToolAsync(session, "generate_view_art", args, deps);
  assert.equal(retry.success, true, retry.error);
  assert.equal(calls.length, 1);
  assert.deepEqual(retry.details?.["updatedLoops"], [2]);
  const decoded = parseView(session.container.getResource("view", 7)!, session.profile);
  assert.equal(decoded.loops[2]!.cels[0]!.height, 28);
});

function existingWalker() {
  const session = createAgentSessionState();
  const cel = { width: 2, height: 1, transparentColor: 0, pixels: [1, 0] };
  const spec: BuildViewInput = {
    description: "Courier",
    loops: [
      { cels: [cel] },
      { mirrorLoop: 0 },
      { cels: [cel] },
      { cels: [cel] },
      { mirrorLoop: 0 },
    ],
  };
  session.container.putResource("view", 7, buildView(spec, session.profile));
  session.sources.views.set(7, spec);
  return session;
}

function openWalkerWorkspace(base: AgentSessionState) {
  const files = Object.fromEntries(base.getFiles());
  const profileId = base.profile.id;
  const source = base.sources.views.get(7);
  const { documents, diagnostics } = readProjectDocuments({
    files,
    profileId,
    sources: source ? { "view:7": JSON.stringify(source) } : {},
  });
  assert.deepEqual(diagnostics, []);
  const draft = new ProjectDraft(documents);
  const candidate = captureAgentWorkspace({ draft, files, profileId }).openToolState();
  return {
    state: candidate.state,
    handover() {
      draft.apply(candidate.finish("Generate courier art"));
      const saved = draft.select(["view:7"]).documents();
      assert.equal(typeof saved["view:7"], "string");
      return captureAgentWorkspace({
        draft: new ProjectDraft(saved),
        files,
        profileId,
      }).openToolState().state;
    },
  };
}

test("one directional sheet compiles aligned, aspect-correct cels and preserves unrelated art", async () => {
  const workspace = openWalkerWorkspace(existingWalker());
  const session = workspace.state;
  const calls: AgentImageGenerateRequest[] = [];
  const result = await executeAgentToolAsync(session, "generate_view_art", walkerArgs, {
    allowedTools: AUTHORING_TOOL_NAMES,
    imageGenerator: {
      ...fakeCelSheetGenerator(),
      supportsTransparency: false,
      async generate(request) {
        calls.push(request);
        return { ok: true, image: fourDirectionSheet() };
      },
    },
  });
  assert.equal(result.success, true, result.error);
  assert.equal(calls.length, 1);
  assert.deepEqual(result.details?.["updatedLoops"], [0, 1, 2, 3]);
  assert.match(result.message ?? "", /loops 0–3 have 3 cels each/);
  assert.equal(calls[0]?.size, "1536x1024");
  assert.match(calls[0]!.prompt, /row 1.*right.*row 2.*front.*row 3.*back/is);
  assert.match(calls[0]!.prompt, /neutral standing/i);
  assert.match(calls[0]!.prompt, /solid flat background/i);
  assert.doesNotMatch(calls[0]!.prompt, /transparent background/i);
  assert.equal(session.sources.views.get(7)?.loops[1]?.mirrorLoop, 0);
  const payload = session.container.getResource("view", 7)!;
  assert.equal(openViewDocument(payload, session.profile).loops[1]?.alias, 0);
  const view = parseView(payload, session.profile);
  assert.equal(view.description, "Courier");
  assert.deepEqual([...view.loops[4]!.cels[0]!.pixels], [0, 1]);
  assert.deepEqual(
    view.loops.slice(0, 4).map(({ cels }) => cels.map(({ width, height }) => [width, height])),
    [10, 10, 6, 4].map((width) => Array.from({ length: 3 }, () => [width, 20])),
  );
  const opaque = (loop: number, cel: number) => {
    const frame = view.loops[loop]!.cels[cel]!;
    return Array.from({ length: frame.height }, (_, y) =>
      [...frame.pixels.slice(y * frame.width, (y + 1) * frame.width)]
        .map((colour) => (colour === frame.transparentColor ? "." : colour.toString(16)))
        .join(""),
    );
  };
  assert.deepEqual(opaque(0, 0).slice(0, 3), [".cccc7777.", ".cccc7777.", ".77777777."]);
  assert.deepEqual(
    opaque(1, 0),
    opaque(0, 0).map((row) => [...row].reverse().join("")),
  );
  assert.equal(opaque(0, 1)[0], "..........", "short stride keeps its original proportions");
  assert.equal(opaque(2, 0)[2], "ccc222");
  assert.equal(opaque(3, 0)[4], "cc11");
  assert.deepEqual(
    [opaque(0, 0)[19], opaque(0, 1)[19], opaque(3, 2)[19]],
    [".77777777.", "7777777777", "1111"],
  );
  assert.match(result.images![0]!.caption, /L0 C0 \(10x20\)/);

  const reopened = workspace.handover();
  assert.deepEqual(reopened.container.getResource("view", 7), payload);
  assert.equal(reopened.sources.views.get(7)?.loops[1]?.mirrorLoop, 0);
  const edited = executeAgentTool(reopened, "edit_cels", {
    num: 7,
    expectedRevision: result.details?.["revision"],
    patches: [{ loop: 0, cel: 0, recolor: [{ from: 12, to: 4 }] }],
  });
  assert.equal(edited.success, true, edited.error);
  const patchedView = parseView(reopened.container.getResource("view", 7)!, reopened.profile);
  assert.ok(patchedView.loops[0]!.cels[0]!.pixels.includes(4));

  assert.equal(
    executeAgentTool(session, "write_logic", {
      room: 0,
      source: "if (!isset(f200)) {set(f200);new.room(1);} call.v(v0);return;",
    }).success,
    true,
  );
  session.container.putResource(
    "picture",
    1,
    Uint8Array.of(0xf2, 0, 0xf6, 0, 128, 79, 128, 0xf6, 86, 128, 159, 128, 0xff),
  );
  const room = executeAgentTool(session, "write_room", {
    room: 1,
    picture: 1,
    egoView: 7,
    title: "Passage",
    description: "A gap in a low wall.",
    expectedRevision: "absent",
    spawn: { x: 80, y: 120, horizon: 36 },
    exits: [],
    interactions: [],
  });
  assert.equal(room.success, true, room.error);
  const played = playtestRoom(session, {
    room: 1,
    steps: [{ action: "move", direction: "down", ticks: 20 }],
    expect: {},
  });
  assert.equal(played.success, true, played.error);
  const [step] = played.details?.["steps"] as { xAfter: number; yAfter: number }[];
  assert.equal(step?.xAfter, 80);
  assert.equal(step?.yAfter, 140, "the six-pixel front loop walks through the six-pixel gap");
});

test("directional generation hands over a native-only VIEW with retained art and mirror linkage", async () => {
  const base = existingWalker();
  const source = base.sources.views.get(7)!;
  const native = buildView(
    {
      ...source,
      loops: [
        ...source.loops.slice(0, 4),
        { mirrorLoop: 2 },
        { cels: [{ width: 2, height: 1, transparentColor: 3, pixels: [2, 3] }] },
        { mirrorLoop: 5 },
      ],
    },
    base.profile,
  );
  base.container.putResource("view", 7, native);
  base.sources.views.delete(7);
  const before = openViewDocument(native, base.profile);
  assert.equal(before.loops[4]?.alias, 2);
  assert.equal(before.loops[6]?.alias, 5);
  const workspace = openWalkerWorkspace(base);
  assert.equal(workspace.state.sources.views.has(7), false);

  const result = await executeAgentToolAsync(workspace.state, "generate_view_art", walkerArgs, {
    allowedTools: AUTHORING_TOOL_NAMES,
    imageGenerator: {
      ...fakeCelSheetGenerator(),
      async generate() {
        return { ok: true, image: fourDirectionSheet() };
      },
    },
  });
  assert.equal(result.success, true, result.error);
  const reopened = workspace.handover();
  const payload = reopened.container.getResource("view", 7)!;
  assert.deepEqual(payload, workspace.state.container.getResource("view", 7));
  const view = openViewDocument(payload, reopened.profile);
  assert.equal(view.description, "Courier");
  assert.equal(view.loops[4]?.alias, null);
  assert.deepEqual([...view.loops[4]!.cels[0]!.pixels], [0, 1]);
  assert.equal(view.loops[6]?.alias, 5);
  assert.equal(reopened.sources.views.get(7)?.loops[6]?.mirrorLoop, 5);
  assert.equal(view.loops[6]?.cels[0]?.transparent, 3);
  assert.deepEqual([...view.loops[6]!.cels[0]!.pixels], [3, 2]);
});

test("compiled cels remove fringe and isolated samples while keeping detached detail", async () => {
  const width = 64;
  const height = 64;
  const rgba = new Uint8Array(width * height * 4);
  const paint = (x0: number, x1: number, y0: number, y1: number, colour: number[]) => {
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) rgba.set(colour, (y * width + x) * 4);
  };
  paint(16, 48, 16, 56, [170, 170, 170, 255]);
  // The left fleck samples as one pixel after its low-alpha connection disappears.
  paint(1, 6, 28, 34, [255, 255, 255, 255]);
  paint(6, 16, 30, 31, [255, 255, 255, 150]);
  paint(20, 21, 30, 31, [0, 0, 0, 0]);
  paint(56, 63, 36, 44, [0, 170, 0, 255]);
  paint(0, 1, 63, 64, [255, 255, 255, 255]);

  const session = createAgentSessionState();
  const result = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      ...walkerArgs,
      layout: null,
      cels: 1,
      height: 10,
    },
    {
      allowedTools: AUTHORING_TOOL_NAMES,
      imageGenerator: {
        ...fakeCelSheetGenerator(),
        async generate() {
          return {
            ok: true,
            image: { width, height, rgba, encodedBytes: rgba, mime: "image/png" },
          };
        },
      },
    },
  );
  assert.equal(result.success, true, result.error);
  const cel = parseView(session.container.getResource("view", 7)!).loops[0]!.cels[0]!;
  assert.deepEqual([cel.width, cel.height], [8, 10]);
  assert.deepEqual([...cel.pixels.slice(24, 32)], [0, 0, 0, 7, 7, 7, 0, 0]);
  assert.deepEqual([...cel.pixels.slice(40, 48)], [0, 0, 7, 7, 7, 7, 0, 2]);
  assert.deepEqual([...cel.pixels.slice(72)], [0, 0, 7, 7, 7, 7, 0, 0]);
});

test("an opaque generated cel keeps the background and small detached details inside its bounds", async () => {
  const width = 64;
  const height = 64;
  const rgba = solidRgba(width, height, 0, 0, 170);
  for (let y = 16; y < 48; y++) {
    for (let x = 16; x < 48; x++) {
      if (x < 20 || x >= 44 || y < 20 || y >= 44) rgba.set([170, 0, 0, 255], (y * width + x) * 4);
    }
  }
  // Four green source pixels are less than 2% of the surrounding red frame.
  for (const y of [32, 33])
    for (const x of [32, 33]) rgba.set([0, 170, 0, 255], (y * width + x) * 4);
  const image = { width, height, rgba, encodedBytes: rgba, mime: "image/png" };
  for (const transparent of [true, false]) {
    const session = createAgentSessionState();
    const result = await executeAgentToolAsync(
      session,
      "generate_view_art",
      { ...walkerArgs, layout: "strip", cels: 1, height: 32, transparent },
      {
        allowedTools: AUTHORING_TOOL_NAMES,
        imageGenerator: {
          ...fakeCelSheetGenerator(),
          supportsTransparency: false,
          async generate() {
            return { ok: true, image };
          },
        },
      },
    );
    assert.equal(result.success, true, result.error);
    const cel = parseView(session.container.getResource("view", 7)!, session.profile).loops[0]!
      .cels[0]!;
    assert.deepEqual([cel.width, cel.height], [16, 32]);
    // At 2:1, row 16 samples y=32 and columns 0..15 sample x=17,19,...,47.
    const row = [...cel.pixels.slice(16 * 16, 17 * 16)];
    assert.deepEqual(
      row,
      transparent
        ? [4, 4, ...Array<number>(12).fill(cel.transparentColor), 4, 4]
        : [4, 4, 1, 1, 1, 1, 1, 1, 2, 1, 1, 1, 1, 1, 4, 4],
    );
    if (!transparent) assert.equal(cel.pixels.includes(cel.transparentColor), false);
  }
});

test("directional sheet rejection leaves the previous VIEW and source intact", async () => {
  for (const [sheet, error] of [
    [fourDirectionSheet({ omitBackCel: true }), /row 3.*cel 2|row 3.*column 3/i],
    [fourDirectionSheet({ crossBoundary: true }), /cross.*cell|cross.*column/i],
  ] as const) {
    const session = existingWalker();
    const before = session.container.getResource("view", 7)!.slice();
    const source = session.sources.views.get(7);
    const result = await executeAgentToolAsync(session, "generate_view_art", walkerArgs, {
      allowedTools: AUTHORING_TOOL_NAMES,
      imageGenerator: {
        ...fakeCelSheetGenerator(),
        async generate() {
          return { ok: true, image: sheet };
        },
      },
    });
    assert.equal(result.success, false);
    assert.match(result.error ?? "", error);
    assert.deepEqual(session.container.getResource("view", 7), before);
    assert.equal(session.sources.views.get(7), source);
  }
});

test("a rejected VIEW write leaves pending source edits out of the session", async () => {
  const session = existingWalker();
  const before = session.container.getResource("view", 7)!.slice();
  const source = session.sources.views.get(7);
  session.container.putResource = () => {
    throw new Error("Injected volume capacity failure");
  };
  const result = await executeAgentToolAsync(session, "generate_view_art", walkerArgs, {
    allowedTools: AUTHORING_TOOL_NAMES,
    imageGenerator: {
      ...fakeCelSheetGenerator(),
      async generate() {
        return { ok: true, image: fourDirectionSheet() };
      },
    },
  });
  assert.equal(result.success, false);
  assert.match(result.error ?? "", /volume capacity failure/i);
  assert.deepEqual(session.container.getResource("view", 7), before);
  assert.equal(session.sources.views.get(7), source);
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
  assert.match(promptOn, /write_view.*14px/i);
  const playtestTool = AGENT_TOOLS.find((t) => t.name === "playtest_room")!;
  assert.match(playtestTool.description, /at most 9 checkpoints total across all steps/);
  const writeViewTool = AGENT_TOOLS.find((t) => t.name === "write_view")!;
  assert.match(writeViewTool.description, /tiny geometric props under ~14px tall/);
});

test("four_direction sheets slice along clear row and column gutters when poses drift across equal thirds", async () => {
  const width = 256;
  const height = 240;
  const rgba = new Uint8Array(width * height * 4);
  const paint = (x0: number, x1: number, y0: number, y1: number, colour: number[]) => {
    for (let y = y0; y < y1; y++)
      for (let x = x0; x < x1; x++) rgba.set(colour, (y * width + x) * 4);
  };
  // Equal thirds would cut at y = 80 and y = 160; row 0 extends to y = 88 and
  // column 0 extends to x = 70 (crossing x = 64), but clear gutters remain.
  const rowRanges: readonly [number, number, number[]][] = [
    [16, 88, [170, 0, 0, 255]],
    [98, 166, [0, 170, 0, 255]],
    [176, 232, [0, 0, 170, 255]],
  ];
  const colRanges: readonly [number, number][] = [
    [10, 70],
    [82, 128],
    [140, 192],
    [206, 248],
  ];
  for (const [y0, y1, colour] of rowRanges)
    for (const [x0, x1] of colRanges) paint(x0, x1, y0, y1, colour);

  const session = createAgentSessionState();
  const result = await executeAgentToolAsync(
    session,
    "generate_view_art",
    {
      ...walkerArgs,
      layout: "four_direction",
      cels: 4,
      height: 24,
    },
    {
      allowedTools: AUTHORING_TOOL_NAMES,
      imageGenerator: {
        ...fakeCelSheetGenerator(),
        async generate() {
          return {
            ok: true,
            image: { width, height, rgba, encodedBytes: rgba, mime: "image/png" },
          };
        },
      },
    },
  );
  assert.equal(result.success, true, result.error);
  const view = parseView(session.container.getResource("view", 7)!);
  assert.equal(view.loops.length, 4);
  for (const loop of view.loops) assert.equal(loop.cels.length, 4);
});
