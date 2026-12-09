import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgentSessionState, type AgentToolResult } from "../src/agent/agentState.ts";
import {
  AGENT_TOOLS,
  AUTHORING_TOOL_NAMES,
  executeAgentTool,
  executeAgentToolAsync,
} from "../src/agent/tools.ts";
import {
  splitToolResult,
  openAiToolContent,
  anthropicToolContent,
  anthropicToolDefinitions,
  anthropicToolResult,
  geminiToolDefinitions,
  geminiToolResponse,
  geminiUserParts,
  projectToolResult,
  PROVIDER_IMAGE_BYTES,
  PROVIDER_IMAGE_EDGE,
  serializeAgentLog,
} from "../src/agent/toolTransport.ts";
import { validateTranscript } from "../src/agent/transcript.ts";
import { migrateAgentChats } from "../src/agent/chats.ts";
import { assembleLogic } from "../src/logic/assembler.ts";
import { buildWordsTok } from "../src/logic/words.ts";
import { compilePictureSource } from "../src/picture/source.ts";
import { buildView } from "../src/view/view.ts";
import { openContainer } from "../src/container/container.ts";
import { Engine } from "../src/runtime/engine.ts";
import { assertNoImageData } from "./modelText.ts";
import { createSelectionEdit, SELECTION_TOOLS } from "../src/agent/selectionTools.ts";
import { draftRevision, pictureAgentScope } from "../src/studio/agentScope.ts";
import { compileEditDocument } from "../src/studio/editValidation.ts";
import { parsePictureDocument } from "../src/studio/pictureDocument.ts";
import { AFTER_BRIDGE, BRIDGE_SOURCE } from "./studioAgentFixtures.ts";

const picture = { room: 1, source: "vis 1\nfill 0,0\nend" };

test("picture revisions send compact text and byte-exact images to both providers", () => {
  const session = createAgentSessionState();
  for (let round = 1; round <= 4; round++) {
    const result = executeAgentTool(session, "write_picture", picture);
    assert.equal(result.success, true);
    const content = splitToolResult(result);
    assertNoImageData(content.text, "picture text");
    assert.match(content.text, new RegExp(`Revision ${round}.`));
    assert.equal(content.images.length, 1);
    for (const blocks of [openAiToolContent(content), anthropicToolContent(content)]) {
      assert.equal(blocks.length, 3);
      const image = blocks[2]!;
      const encoded =
        image.type === "input_image"
          ? image.image_url.split(",")[1]!
          : image.type === "image"
            ? image.source.data
            : "";
      assert.deepEqual(new Uint8Array(Buffer.from(encoded, "base64")), result.images![0]!.png);
    }
  }
});

test("tool transport refuses binary fields outside image attachments", () => {
  assert.throws(
    () =>
      splitToolResult({
        success: true,
        details: { nested: { pixels: new Uint8Array([1, 2, 3]) } },
      }),
    /binary.*image/i,
  );
});

test("source reads carry the source once without dropping other metadata", () => {
  const source = "return;";
  const result = splitToolResult({
    success: true,
    message: `Source:\n${source}`,
    details: { source, bytes: 1 },
  });
  assert.deepEqual(JSON.parse(result.text), {
    success: true,
    message: `Source:\n${source}`,
    details: { bytes: 1 },
  });
});

test("debug logs summarize image bytes without expanding them into JSON properties", () => {
  const result = executeAgentTool(createAgentSessionState(), "write_picture", picture);
  const logged = serializeAgentLog({ result });
  assert.deepEqual(JSON.parse(logged).result.images[0].png, {
    binaryBytes: result.images![0]!.png.byteLength,
  });
});

test("maximum view and sound read pages stay within the transport bound", () => {
  const session = createAgentSessionState();
  session.container.putResource(
    "view",
    3,
    buildView({
      loops: [
        {
          cels: [
            {
              width: 160,
              height: 168,
              transparentColor: 0,
              pixels: new Uint8Array(160 * 168).fill(1),
            },
          ],
        },
      ],
    }),
  );
  const cel = executeAgentTool(session, "read_view", {
    num: 3,
    cels: [{ loop: 0, cel: 0 }],
    rows: true,
  });
  assertTransport("read_view", "maximum cel rows", cel);

  const events = Array.from({ length: 128 }, () => ({ note: "C4", beats: 16, repeat: 32 }));
  assert.equal(
    executeAgentTool(session, "write_music", {
      num: 4,
      tempo: 40,
      tracks: [{ channel: "melody", volume: 15, events }],
    }).success,
    true,
  );
  const sound = executeAgentTool(session, "read_sound", {
    num: 4,
    channel: 0,
    offset: 4032,
    limit: 64,
  });
  assertTransport("read_sound", "maximum page", sound);
});

function bootedSession() {
  const session = createAgentSessionState();
  session.wordsPayload = buildWordsTok([{ word: "look", id: 10 }]);
  session.sources.words.set("look", 10);
  session.container.putResource(
    "view",
    0,
    buildView({ loops: [{ cels: [{ width: 1, height: 1, transparentColor: 0, pixels: [2] }] }] }),
  );
  session.container.putResource("picture", 1, compilePictureSource("vis 1\nfill 0,0\nend").bytes);
  session.container.putResource(
    "logic",
    0,
    assembleLogic("if (!isset(f200)) { set(f200); new.room(1); } call.v(v0); return;", {
      dictionary: session.sources.words,
    }).payload,
  );
  session.container.putResource(
    "logic",
    1,
    assembleLogic(
      "if (isset(f5)) { assignn(v10,1); load.pic(v10); draw.pic(v10); show.pic(); load.view(0); animate.obj(0); set.view(0,0); position(0,80,120); draw(0); accept.input(); } return;",
      { dictionary: session.sources.words },
    ).payload,
  );
  session.container.putResource(
    "logic",
    2,
    assembleLogic("set(f32);", { dictionary: session.sources.words }).payload,
  );
  return session;
}

function assertTransport(name: string, path: string, result: AgentToolResult): void {
  // The wire contract is the projected result: oversized detail fields evict
  // into the session's diagnostic store and page via read_diagnostic.
  const projected = projectToolResult(result, new Map(), `${name}-${path}`);
  const content = splitToolResult(projected);
  assert.ok(content.text.length < 12000, `${name} ${path}: oversized metadata`);
  assert.equal(
    JSON.parse(content.text).images,
    undefined,
    `${name} ${path}: images leaked to JSON`,
  );
  assert.equal(content.images.length, result.images?.length ?? 0);
  for (const image of content.images) {
    assert.ok(image.png.length <= PROVIDER_IMAGE_BYTES, `${name} ${path}: oversized image`);
    // IHDR width and height: the big-endian words at bytes 16 and 20.
    const view = new DataView(image.png.buffer, image.png.byteOffset);
    assert.ok(
      Math.max(view.getUint32(16), view.getUint32(20)) <= PROVIDER_IMAGE_EDGE,
      `${name} ${path}: image side over the provider limit`,
    );
    assert.deepEqual([...image.png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  }
  for (const blocks of [openAiToolContent(content), anthropicToolContent(content)]) {
    assert.equal(blocks.length, 1 + content.images.length * 2);
    for (let image = 0; image < content.images.length; image++) {
      const block = blocks[2 + image * 2]!;
      const encoded =
        block.type === "input_image"
          ? block.image_url.split(",")[1]!
          : block.type === "image"
            ? block.source.data
            : "";
      assert.deepEqual(
        new Uint8Array(Buffer.from(encoded, "base64")),
        content.images[image]!.png,
        `${name} ${path}: provider image changed bytes`,
      );
    }
  }
}

interface TransportCase {
  /** Args, or a thunk when they embed a revision read at call time. */
  good: Record<string, unknown> | (() => Record<string, unknown>);
  bad: Record<string, unknown> | (() => Record<string, unknown>);
}

test("every catalog tool produces bounded binary-free transport on real success and failure paths", async () => {
  const session = bootedSession();
  session.diagnostics.set("d0", {
    success: true,
    message: "stored artifact",
    details: { note: "retrievable" },
  });
  const logicRead = executeAgentTool(session, "read_logic", { num: 2, offset: null, limit: null });
  const celRead = executeAgentTool(session, "read_view", {
    num: 0,
    cels: null,
    rows: null,
  });
  const roomRead = executeAgentTool(session, "read_logic", { num: 1, offset: null, limit: null });
  assert.equal(logicRead.success, true);
  assert.equal(celRead.success, true);
  assert.equal(roomRead.success, true);

  const cases: Record<string, TransportCase | Record<string, unknown>> = {
    reserve_name: {
      good: { name: "gate_open", kind: "flag", id: null },
      bad: { name: "Not valid", kind: "flag", id: null },
    },
    write_objects: {
      good: {
        mode: "merge",
        objects: null,
        item: { id: null, name: "Brass key", location: "room", room: 1 },
      },
      bad: {
        mode: "merge",
        objects: null,
        item: { id: -1, name: "Bad", location: "room", room: 1 },
      },
    },
    edit_source: {
      // The revision covers text plus compilation context; earlier cases may
      // have moved the dictionary or bindings, so read it fresh at call time.
      good: () => ({
        kind: "logic",
        num: 2,
        expectedRevision: executeAgentTool(session, "read_logic", {
          num: 2,
          offset: null,
          limit: null,
        }).details?.["revision"],
        edits: [{ find: "set(f32);", replace: "set(f33);" }],
      }),
      bad: {
        kind: "logic",
        num: 2,
        expectedRevision: "stale",
        edits: [{ find: "set(f32);", replace: "set(f33);" }],
      },
    },
    update_plan: {
      good: {
        rooms: [{ num: 1, title: "Start", description: "A start room.", exits: [] }],
        facts: [],
        quests: [],
      },
      bad: { rooms: null, facts: [], quests: [] },
    },
    edit_cels: {
      good: {
        num: 0,
        expectedRevision: celRead.details?.["revision"],
        patches: [{ loop: 0, cel: 0, rows: ["3"] }],
      },
      bad: { num: 0, expectedRevision: "stale", patches: [{ loop: 0, cel: 0, rows: ["4"] }] },
    },
    write_music: {
      good: {
        num: 6,
        tempo: 120,
        tracks: [
          {
            channel: "melody",
            volume: 12,
            events: [{ note: "C4", beats: 1, repeat: 1 }],
          },
        ],
      },
      bad: {
        num: 6,
        tempo: 0,
        tracks: [
          {
            channel: "melody",
            volume: 12,
            events: [{ note: "C4", beats: 1, repeat: 1 }],
          },
        ],
      },
    },
    read_sound: {
      good: { num: 6, channel: null, offset: null, limit: null },
      bad: { num: 255, channel: null, offset: null, limit: null },
    },
    play_sound: {
      good: { num: 6, startSeconds: null, durationSeconds: null, device: null },
      bad: { num: 255, startSeconds: null, durationSeconds: null, device: null },
    },
    configure_launch: {
      good: {
        room: 5,
        action: "create",
        id: null,
        name: "Vacuum death",
        note: null,
        cameFrom: null,
        flags: null,
        variables: null,
        items: null,
        hero: null,
        seed: null,
        selected: null,
      },
      bad: {
        room: 5,
        action: "remove",
        id: "missing",
        name: "Vacuum death",
        note: null,
        cameFrom: null,
        flags: null,
        variables: null,
        items: null,
        hero: null,
        seed: null,
        selected: null,
      },
    },
    draw_picture_items: {
      good: { room: 5, backgroundColor: 1, shapes: [] },
      bad: { room: 5, backgroundColor: 16, shapes: [] },
    },
    add_priority: {
      good: () => {
        const source =
          '# @item tree "Tree" art\nvis 2\npri off\nrect 20,50 30,80\nfill 25,60\n# @end\nend';
        assert.ok(executeAgentTool(session, "write_picture", { room: 7, source }).success);
        const read = executeAgentTool(session, "read_picture", { num: 7 });
        return {
          num: 7,
          itemId: "tree",
          expectedRevision: read.details?.["revision"],
          baseY: null,
          priorityBase: null,
        };
      },
      bad: { num: 7, itemId: "tree", expectedRevision: "stale", baseY: null, priorityBase: null },
    },
    read_room: {
      good: {
        room: 1,
        state: { variables: null, flags: null, compact: null },
        frames: { count: 1, stride: 1, sheet: false, plane: null },
      },
      bad: { room: 999, state: null, frames: null },
    },
    write_words: { words: ["look", "east"] },
    write_view: {
      good: { num: 3, source: "view\ncel dot 1 1 0\n5\nendcel\nloop 0 dot\nendview" },
      bad: { num: 3, source: "view\ncel dot 2 1 0\n5\nendcel\nloop 0 dot\nendview" },
    },
    write_logic: { room: 3, source: "return;" },
    write_picture: { room: 4, source: "vis 1\nfill 0,0\nend" },
    write_sound: {
      num: 7,
      tracks: [{ notes: [{ note: "C4", duration: 4, freqDivisor: null, attenuation: null }] }],
    },
    read_logic: { num: 1, offset: null, limit: null },
    read_picture: { num: 1, offset: null, limit: null, include: null },
    read_view: { num: 0, cels: [{ loop: 0, cel: 0 }], rows: true },
    read_words: { prefix: null, exact: null, offset: null, limit: null },
    read_plan: {
      good: { filter: "slots", section: null, name: null, offset: null, kind: "logic" },
      bad: { filter: "invalid", section: null, name: null, offset: null, kind: null },
    },
    read_command_reference: {
      good: { query: "priority", kind: null, offset: null },
      bad: { query: null, kind: "invalid", offset: null },
    },
    read_authoring_guide: {
      good: { topic: "text-and-captions" },
      bad: { topic: "jokes" },
    },
    read_game_tests: { good: { names: null }, bad: { names: 42 } },
    run_game_tests: { good: { names: null }, bad: { names: ["no such test"] } },
    write_game_tests: {
      good: {
        mode: "merge",
        names: null,
        tests: [
          {
            name: "look around",
            room: 1,
            spawnX: null,
            spawnY: null,
            steps: [
              { action: "wait", command: null, direction: null, ticks: 2, captureTicks: null },
            ],
            expect: {
              room: 1,
              carriedItems: null,
              flags: null,
              vars: null,
              printed: null,
              text: null,
            },
            cycleBudget: null,
          },
        ],
      },
      bad: { mode: "remove", names: ["never stored"], tests: null },
    },
    playtest_room: {
      room: 1,
      spawnX: null,
      spawnY: null,
      steps: null,
      expect: { room: 1, carriedItems: [], flags: [] },
      fromLiveCheckpoint: null,
    },
    read_diagnostic: {
      good: { id: "d0", fields: null, offset: null, limit: null },
      bad: { id: "d0", fields: null, offset: -1, limit: null },
    },
    finish: { testReasons: null },
    write_room: {
      good: () => ({
        room: 1,
        picture: 1,
        egoView: 0,
        title: "Start",
        description: "A start room.",
        expectedRevision: executeAgentTool(session, "read_logic", {
          num: 1,
          offset: null,
          limit: null,
        }).details?.["revision"],
        spawn: { x: 80, y: 120, horizon: 36 },
        exits: [],
        interactions: [],
      }),
      bad: { room: 99 },
    },
  };
  // The Studio tools run against a creator's selection: the river-and-bridge
  // fixture in the Priority lens, attached to the shared deps below.
  const bridge = compileEditDocument(parsePictureDocument(BRIDGE_SOURCE).document, session.profile);
  const studio = createSelectionEdit({
    scope: pictureAgentScope({
      num: 1,
      compiled: bridge,
      targetIds: ["bridge"],
      lens: "priority",
    }),
    draft: () => ({ kind: "picture", source: BRIDGE_SOURCE }),
    lens: "priority",
  });
  const proposeTool = SELECTION_TOOLS.find((tool) => tool.name === "edit_selection")!;
  const opFields = (
    proposeTool.parameters.properties["pictureOps"] as { items: { required: string[] } }
  ).items.required;
  const crossing = Object.fromEntries(
    opFields.map((field) => [
      field,
      (
        {
          type: "insertShape",
          atLine: AFTER_BRIDGE,
          shape: {
            kind: "rect",
            color: null,
            priority: 3,
            filled: true,
            x1: 60,
            y1: 120,
            x2: 99,
            y2: 139,
            points: null,
          },
          id: "crossing",
          label: "Crossing",
          kind: "walk",
        } as Record<string, unknown>
      )[field] ?? null,
    ]),
  );
  const proposal = (baseRevision: string) => ({
    baseRevision,
    summary: "A walkway under the bridge.",
    pictureOps: [crossing],
    spriteOps: null,
  });
  cases["read_edit_context"] = { good: { images: true }, bad: { images: "yes" } };
  cases["read_reference_image"] = {
    good: { id: "art-0123456789", size: "small", region: null, grid: true },
    bad: { id: "art-0000000000", size: "small", region: null, grid: null },
  };
  cases["generate_picture_art"] = {
    good: {
      room: 9,
      prompt: "A sunny meadow with a cottage",
      includePriority: false,
      quality: "low",
      priorityBase: null,
    },
    bad: {
      room: -1,
      prompt: "A sunny meadow",
      includePriority: false,
      quality: "low",
      priorityBase: null,
    },
  };
  cases["generate_view_art"] = {
    good: {
      num: 9,
      prompt: "A small glowing lantern",
      cels: 1,
      height: 16,
      loop: 0,
      replace: true,
      mirrorOppositeLoop: false,
      transparent: true,
      quality: "low",
    },
    bad: {
      num: -1,
      prompt: "A small glowing lantern",
      cels: 1,
      height: 16,
      loop: 0,
      replace: true,
      mirrorOppositeLoop: false,
      transparent: true,
      quality: "low",
    },
  };
  cases["edit_selection"] = {
    good: proposal(draftRevision({ kind: "picture", source: BRIDGE_SOURCE })),
    bad: proposal("picture-1-00000000"),
  };
  // After edit_selection's candidate: the first call withdraws it, the second finds none.
  cases["withdraw_selection"] = {
    good: { reason: "It cannot meet the request." },
    bad: { reason: "It cannot meet the request." },
  };
  const directCases = cases;
  for (const [name, value] of Object.entries(directCases)) {
    if ("good" in value && "bad" in value) continue;
    const good = value;
    let bad: Record<string, unknown>;
    if (name === "write_words" || name === "read_words" || name === "write_objects")
      bad = { ...good, offset: -1 };
    else if (name === "write_view") bad = { ...good, num: -1 };
    else if (name === "write_logic") bad = { room: 3, source: "not valid !!!" };
    else if (name === "write_picture") bad = { room: -1, source: "end" };
    else if (name === "write_sound") bad = { ...good, num: -1 };
    else if (name === "read_logic" || name === "read_picture" || name === "read_view")
      bad = { ...good, num: 255 };
    else if (name === "playtest_room") bad = { ...good, room: 0 };
    else bad = good;
    directCases[name] = { good, bad };
  }
  const deps = {
    allowedTools: AGENT_TOOLS.map((tool) => tool.name),
    selection: studio,
    references: {
      art: [
        {
          id: "art-0123456789",
          label: "Room plate",
          target: { kind: "room" as const, num: 1 },
          note: "",
          attached: true,
          pixels: () => ({
            width: 320,
            height: 200,
            rgba: new Uint8Array(320 * 200 * 4).fill(200),
          }),
        },
      ],
    },
    imageGenerator: {
      provider: "gemini" as const,
      model: "gemini-nano-banana-3",
      supportsTransparency: true,
      generate: async () => {
        const rgba = new Uint8Array(16 * 16 * 4);
        for (let y = 4; y < 12; y++)
          for (let x = 4; x < 12; x++) rgba.set([0, 170, 0, 255], (y * 16 + x) * 4);
        return {
          ok: true as const,
          image: {
            width: 16,
            height: 16,
            rgba,
            encodedBytes: new Uint8Array(8),
            mime: "image/png",
          },
        };
      },
    },
    frames: {
      read: async () => [
        {
          cycle: 1,
          visual: new Uint8Array(160 * 168),
          priority: new Uint8Array(160 * 168).fill(4),
          text: new Uint8Array(40 * 25 * 2),
          picRow: 1,
        },
      ],
    },
    engine: {
      objects: async () => [{ num: 0, x: 80, y: 120 }],
      state: async () => ({
        room: 1,
        previousRoom: 0,
        profile: "2.936",
        egoX: 80,
        egoY: 120,
        egoDirection: 0,
        horizon: 36,
        modalKind: null,
        lastInputLine: "",
      }),
    },
  };
  const expectedCatalog = [
    "add_priority",
    "configure_launch",
    "edit_source",
    "finish",
    "generate_picture_art",
    "generate_view_art",
    "read_plan",
    "edit_cels",
    "playtest_room",
    "play_sound",
    "edit_selection",
    "read_authoring_guide",
    "read_command_reference",
    "read_diagnostic",
    "read_edit_context",
    "read_game_tests",
    "read_logic",
    "read_picture",
    "read_room",
    "read_sound",
    "read_view",
    "read_words",
    "reserve_name",
    "run_game_tests",
    "update_plan",
    "read_reference_image",
    "withdraw_selection",
    "write_game_tests",
    "write_objects",
    "write_logic",
    "write_music",
    "write_picture",
    "write_room",
    "draw_picture_items",
    "write_sound",
    "write_view",
    "write_words",
  ].sort();
  assert.deepEqual(AGENT_TOOLS.map((tool) => tool.name).sort(), expectedCatalog);
  assert.deepEqual(Object.keys(directCases).sort(), expectedCatalog);
  for (const [name, value] of Object.entries(directCases)) {
    assert.ok("good" in value && "bad" in value);
    const paths = value as unknown as TransportCase;
    const goodArgs = typeof paths.good === "function" ? paths.good() : paths.good;
    const good = await executeAgentToolAsync(session, name, goodArgs, deps);
    assert.equal(good.success, true, `${name}: ${good.error}`);
    assertTransport(name, "success", good);
    const failureState = name === "finish" ? createAgentSessionState() : session;
    const failureDeps = deps;
    const badArgs = typeof paths.bad === "function" ? paths.bad() : paths.bad;
    const failure = await executeAgentToolAsync(failureState, name, badArgs, failureDeps);
    assert.equal(failure.success, false, `${name}: invalid args unexpectedly succeeded`);
    assertTransport(name, "failure", failure);
  }
});

test("model-facing projection evicts large fields into a retrievable diagnostic", () => {
  const session = createAgentSessionState();
  const full: AgentToolResult = {
    success: true,
    message: "Read logic 1.",
    details: {
      num: 1,
      revision: "34-48575beb",
      source: 'print("' + "x".repeat(9000) + '");',
      history: Array.from({ length: 500 }, (_, i) => `step ${i} with detail`),
    },
  };
  const projected = projectToolResult(full, session.diagnostics, "d1");
  assert.equal(projected.details?.["num"], 1);
  assert.equal(projected.details?.["revision"], "34-48575beb");
  assert.equal(projected.details?.["diagnosticId"], "d1");
  assert.deepEqual(projected.details?.["truncatedFields"], ["source", "history"]);
  assert.match(projected.message ?? "", /d1/);
  assert.equal(session.diagnostics.get("d1"), full);

  // Small details pass through unchanged — no artifact, no pointer.
  const compact = projectToolResult(
    { success: false, error: "nope", details: { num: 2 } },
    session.diagnostics,
    "d2",
  );
  assert.deepEqual(compact.details, { num: 2 });
  assert.equal(session.diagnostics.has("d2"), false);

  const read = executeAgentTool(session, "read_diagnostic", {
    id: "d1",
    fields: ["history", "missing"],
    offset: null,
    limit: null,
  });
  assert.equal(read.success, true, read.error ?? "");
  assert.match(read.message ?? "", /step 3 with detail/);
  assert.match(read.message ?? "", /missingFields/);

  const absent = executeAgentTool(session, "read_diagnostic", {
    id: "d9",
    fields: null,
    offset: null,
    limit: null,
  });
  assert.equal(absent.success, false);
});

test("an oversized live field keeps its essential scalars and reports counts", () => {
  // read_room packs room, ego position, modal state and the
  // observation identity into `live` beside unbounded inventory, controls and
  // object tables. Over the field budget those essentials must still reach the
  // model, with the evicted parts marked and counted.
  const session = createAgentSessionState();
  const live = {
    room: 7,
    egoX: 121,
    egoY: 140,
    modalKind: "show.obj",
    checkpoint: 412,
    inventory: Array.from({ length: 150 }, (_, i) => ({
      num: i,
      name: `inventory object number ${i} with a long descriptive name`,
    })),
    controls: Array.from(
      { length: 9 },
      (_, i) => `control ${i}: ` + "very long control description ".repeat(8),
    ),
  };
  const full: AgentToolResult = {
    success: true,
    message: "Room 7.",
    details: {
      live,
      liveObjects: Array.from({ length: 600 }, (_, i) => ({ num: i, name: `obj ${i}` })),
    },
  };
  const projected = projectToolResult(full, session.diagnostics, "live-1");
  const compact = projected.details?.["live"] as Record<string, unknown>;
  assert.equal(compact["room"], 7);
  assert.equal(compact["egoX"], 121);
  assert.equal(compact["egoY"], 140);
  assert.equal(compact["modalKind"], "show.obj");
  assert.equal(compact["checkpoint"], 412);
  assert.deepEqual(compact["inventory"], { truncated: true, items: 150 });
  assert.deepEqual(compact["controls"], { truncated: true, items: 9 });
  const objects = projected.details?.["liveObjects"] as Record<string, unknown>;
  assert.deepEqual(objects, { truncated: true, items: 600 });
  assert.equal(projected.details?.["diagnosticId"], "live-1");
  assert.deepEqual(projected.details?.["truncatedFields"], ["live", "liveObjects"]);
  assert.ok(
    JSON.stringify(compact).length <= 400,
    `summary is ${JSON.stringify(compact).length} characters`,
  );
  const stored = session.diagnostics.get("live-1");
  assert.equal((stored?.details?.["live"] as typeof live).inventory.length, 150);

  // Both provider serializations carry the essentials, not the raw tables.
  for (const content of [splitToolResult(projected)]) {
    for (const text of [
      (openAiToolContent(content)[0] as { text: string }).text,
      (anthropicToolContent(content)[0] as { text: string }).text,
    ]) {
      assert.ok(text.includes('"room":7'));
      assert.ok(text.includes('"egoX":121'));
      assert.ok(text.includes('"items":150'));
      assert.ok(!text.includes("inventory object number 39"));
    }
  }
});

test("tool results carry explicit evidence origins and a resource-set identity", async () => {
  const session = bootedSession();
  const origin = (r: AgentToolResult) => r.details?.["origin"] as Record<string, unknown>;

  const staged = executeAgentTool(session, "read_plan", {
    filter: "slots",
    section: null,
    name: null,
    offset: null,
    kind: null,
  });
  assert.equal(origin(staged)["kind"], "staged");
  const setBefore = String(origin(staged)["resourceSet"]);
  assert.match(setBefore, /^\d+-[0-9a-f]{8}$/);

  // A write moves the resource-set identity; reads after it see the new set.
  assert.equal(
    executeAgentTool(session, "write_words", { words: ["lamp"], groups: null }).success,
    true,
  );
  const staged2 = executeAgentTool(session, "read_plan", {
    filter: "slots",
    section: null,
    name: null,
    offset: null,
    kind: null,
  });
  assert.equal(origin(staged2)["kind"], "staged");
  assert.notEqual(origin(staged2)["resourceSet"], setBefore);

  const boot = executeAgentTool(session, "playtest_room", {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: null,
    expect: { room: 1, carriedItems: [], flags: [] },
    fromLiveCheckpoint: null,
  });
  assert.equal(boot.success, true, boot.error ?? "");
  assert.equal(origin(boot)["kind"], "boot");

  const live = await executeAgentToolAsync(
    session,
    "read_room",
    { room: 1, state: { variables: null, flags: null, compact: null }, frames: null },
    {
      allowedTools: AUTHORING_TOOL_NAMES,
      engine: { objects: () => [{ num: 0 }], state: () => ({ room: 1 }) },
    },
  );
  const liveState = live.details?.["state"] as Record<string, unknown>;
  const liveOrigin = liveState["origin"] as Record<string, unknown>;
  assert.equal(liveOrigin["kind"], "live");
});

test("fromLiveCheckpoint restores the captured live image into the staged changes", async () => {
  const session = bootedSession();
  // Boot a live engine to a snapshottable cycle boundary, then capture it —
  // the same image the worker hands the session while the game is paused.
  const liveEngine = new Engine(
    openContainer(session.getFiles(), { kind: session.profile.container }),
    {
      print: () => {},
      displayAt: () => {},
      statusLine: () => {},
      takeInputLine: () => null,
      takeKeys: () => [],
    },
    session.sources.words,
  );
  let image: Uint8Array | null = null;
  for (let i = 0; i < 200 && !image; i++) {
    liveEngine.tick();
    image = liveEngine.autosaveImage();
  }
  assert.ok(image, "the live game reached a snapshottable boundary");

  const args = {
    room: 1,
    spawnX: null,
    spawnY: null,
    steps: null,
    expect: { room: 1, carriedItems: [], flags: [] },
    cycleBudget: null,
    instructionBudget: null,
    fromLiveCheckpoint: true,
  };
  const candidate = await executeAgentToolAsync(session, "playtest_room", args, {
    allowedTools: AUTHORING_TOOL_NAMES,
    checkpoint: () => image,
  });
  assert.equal(candidate.success, true, candidate.error ?? "");
  const origin = candidate.details?.["origin"] as Record<string, unknown>;
  assert.equal(origin["kind"], "candidate");
  const stagedSet = (
    executeAgentTool(session, "read_plan", {
      filter: "slots",
      section: null,
      name: null,
      offset: null,
      kind: null,
    }).details?.["origin"] as Record<string, unknown>
  )["resourceSet"];
  assert.equal(origin["resourceSet"], stagedSet);

  const detached = await executeAgentToolAsync(session, "playtest_room", args, {
    allowedTools: AUTHORING_TOOL_NAMES,
  });
  assert.equal(detached.success, false);
  assert.match(detached.error ?? "", /live game/);
});

test("Anthropic tool definitions send the catalog schemas verbatim and never strict", () => {
  const definitions = anthropicToolDefinitions(AGENT_TOOLS);
  assert.equal(definitions.length, AGENT_TOOLS.length);
  for (const [index, tool] of definitions.entries()) {
    assert.deepEqual(tool, {
      name: AGENT_TOOLS[index]!.name,
      description: AGENT_TOOLS[index]!.description,
      input_schema: AGENT_TOOLS[index]!.parameters,
    });
    assert.ok(!("strict" in tool), `${tool.name}: strict tools exceed Anthropic grammar limits`);
  }
});

test("Anthropic error results with images are not flagged is_error", () => {
  // The Messages API rejects `is_error: true` unless every block is text; a
  // failed playtest still returns frames, and the JSON text carries success:false.
  const png = new Uint8Array([137, 80, 78, 71]);
  const failed: AgentToolResult = {
    success: false,
    error: "steps[0]: the print modal pauses animation.",
    images: [{ png, caption: "Frame after step 0" }],
  };
  assert.deepEqual(anthropicToolResult("call-1", failed), {
    type: "tool_result",
    tool_use_id: "call-1",
    is_error: false,
    content: [
      { type: "text", text: JSON.stringify({ success: false, error: failed.error }) },
      { type: "text", text: "Frame after step 0" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw==" } },
    ],
  });
  assert.deepEqual(anthropicToolResult("call-2", { success: false, error: "bad" }), {
    type: "tool_result",
    tool_use_id: "call-2",
    is_error: true,
    content: [{ type: "text", text: JSON.stringify({ success: false, error: "bad" }) }],
  });
  assert.equal(anthropicToolResult("call-3", { success: true, message: "ok" }).is_error, false);
});

test("ordinary task details stay inline in the model projection", () => {
  const session = createAgentSessionState();
  const details = {
    errors: Array.from({ length: 20 }, (_, i) => `Distinct error ${i}: ${"x".repeat(120)}`),
  };
  const result = projectToolResult({ success: false, details }, session.diagnostics, "ordinary");
  assert.deepEqual(result.details, details);
  assert.equal(session.diagnostics.has("ordinary"), false);
});

test("diagnostic reads return a complete ordinary diagnostic", () => {
  const session = createAgentSessionState();
  const detail = "diagnostic detail ".repeat(3500);
  session.diagnostics.set("large", { success: false, details: { detail } });
  const read = executeAgentTool(session, "read_diagnostic", { id: "large", fields: ["detail"] });
  assert.equal(read.success, true, read.error ?? "");
  assert.equal(read.details?.["nextOffset"], null);
  assert.ok(read.message?.includes(detail));
});

test("Gemini tool transport encodes multimodal functionResponse parts with $ref and validates transcripts", () => {
  const declarations = geminiToolDefinitions(AGENT_TOOLS);
  assert.equal(declarations.length, AGENT_TOOLS.length);
  assert.ok(declarations.every((d) => typeof d.name === "string" && d.parametersJsonSchema));

  const png = new Uint8Array([137, 80, 78, 71]);
  const response = geminiToolResponse(
    "read_room",
    {
      success: true,
      message: "Rendered",
      images: [{ png, caption: "Room 1" }],
    },
    "call-1",
  );
  assert.deepEqual(response, {
    functionResponse: {
      id: "call-1",
      name: "read_room",
      response: {
        success: true,
        message: "Rendered",
        renderedImages: [{ caption: "Room 1", image: { $ref: "read_room-image-1.png" } }],
      },
      parts: [
        {
          inlineData: {
            mimeType: "image/png",
            displayName: "read_room-image-1.png",
            data: "iVBORw==",
          },
        },
      ],
    },
  });

  const userParts = geminiUserParts({ text: "Look here", images: [{ png, caption: "Sketch" }] });
  assert.deepEqual(userParts, [
    { text: "Look here" },
    { text: "Sketch" },
    { inlineData: { mimeType: "image/png", data: "iVBORw==" } },
  ]);

  const valid = [
    { role: "user", parts: userParts },
    {
      role: "model",
      parts: [
        { text: "Internal reasoning", thought: true },
        {
          functionCall: { id: "call-1", name: "read_room", args: { room: 1 } },
          thoughtSignature: "sig-abc",
        },
      ],
    },
    { role: "user", parts: [response] },
    { role: "model", parts: [{ text: "All set." }] },
  ];
  assert.equal(validateTranscript(valid, "gemini").length, 4);
  const migrated = migrateAgentChats({
    provider: "gemini",
    model: "gemini-4-neon",
    transcript: valid,
  });
  assert.deepEqual(
    migrated.chats[0]?.messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: "Look here\nSketch" },
      { role: "assistant", text: "All set." },
    ],
  );

  // Rejects unpaired functionResponse, forbidden systemInstruction, and invalid roles.
  assert.throws(
    () =>
      validateTranscript(
        [{ role: "user", parts: [{ functionResponse: { name: "read_room", response: {} } }] }],
        "gemini",
      ),
    /no matching call/i,
  );
  assert.throws(
    () =>
      validateTranscript(
        [{ role: "user", parts: [{ text: "hi" }], systemInstruction: {} }],
        "gemini",
      ),
    /Invalid conversation field/i,
  );
  assert.throws(
    () => validateTranscript([{ role: "assistant", parts: [{ text: "wrong role" }] }], "gemini"),
    /user and model/i,
  );
});
