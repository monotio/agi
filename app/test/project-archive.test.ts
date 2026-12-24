import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { inflateSync } from "node:zlib";
import { testProjectId } from "./identity.ts";
import { requireResourceRevision } from "../../src/gameIdentity.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import type { AgentChat, PendingAgentReview } from "../../src/agent/chats.ts";
import {
  buildProjectZip,
  buildPublicGameZip,
  readProjectContext,
} from "../src/archive/projectArchive.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { readImageReferences, traceImageChanges } from "../../src/creative/imageOperations.ts";
import { encodePngRgba } from "../../src/creative/composite.ts";
import { readGameZip, readZipEntries } from "../src/archive/gameZip.ts";
import { buildZip } from "../src/archive/zip.ts";
import { Engine, type EngineHost } from "../../src/runtime/engine.ts";
import { buildView } from "../../src/view/view.ts";
import { compositeFrame } from "../src/render/composite.ts";
import type { AutosaveRecord } from "../src/saves/gameProgress.ts";

test("exports supply an empty OBJECT file and preserve an existing inventory", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const data: { title: string; files: Record<string, Uint8Array> } = {
    title: "Empty pockets",
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
  };
  const opened = await readGameZip(buildPublicGameZip(data));
  // Empty table, maximum drawable object index 255, encrypted with the AGI key.
  assert.deepEqual(opened.files["OBJECT"], Uint8Array.of(65, 118, 150));
  assert.equal(data.files["OBJECT"], undefined, "export leaves the live game unchanged");
  const existing = Uint8Array.of(65, 118, 121);
  data.files["OBJECT"] = existing;
  assert.deepEqual((await readGameZip(buildPublicGameZip(data))).files["OBJECT"], existing);
});

test("project round trip retains private history and deduplicates images; public game omits it", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const image = "data:image/png;base64,iVBORw0KGgo=";
  const data = {
    projectId: testProjectId("demo"),
    title: "Garden",
    provider: "openai",
    model: "gpt-6-sol",
    authoredAt: "2026-01-01",
    files: {
      ...Object.fromEntries(container.files),
      "WORDS.TOK": new Uint8Array(52),
      "PRIVATE.TXT": new TextEncoder().encode("secret prompt"),
    },
    words: [] as [string, number][],
    transcript: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "secret prompt" },
          { type: "input_image", image_url: image },
          { type: "input_image", image_url: image },
        ],
      },
    ],
    authoringState: {
      sources: { logics: [[0, "return;"]] },
      authoring: { version: 1, bindings: {}, world: { rooms: {}, facts: {}, quests: {} } },
    },
    roomGeneration: true,
    library: {
      version: 1 as const,
      revision: requireResourceRevision("1".repeat(64)),
      source: "authored" as const,
      description: "A public garden adventure.",
      author: "Example Author",
      license: "unknown",
      parent: {
        project: testProjectId("seed"),
        revision: requireResourceRevision("2".repeat(64)),
      },
      preview: image,
      validation: { status: "ready" as const, message: "Private local status." },
    },
  };
  const project = await buildProjectZip(data);
  const opened = await readGameZip(project);
  assert.deepEqual(opened.project?.transcript, data.transcript);
  assert.deepEqual(opened.project?.authoringState, data.authoringState);
  assert.equal(opened.roomGeneration, true);
  assert.equal(opened.files["PRIVATE.TXT"], undefined);
  const publicZip = buildPublicGameZip(data);
  assert.equal(new TextDecoder().decode(publicZip).includes("secret prompt"), false);
  const publicGame = await readGameZip(publicZip);
  assert.equal(publicGame.project, undefined);
  assert.deepEqual(publicGame.metadata, {
    description: "A public garden adventure.",
    author: "Example Author",
    license: "unknown",
    parent: { project: testProjectId("seed"), revision: requireResourceRevision("2".repeat(64)) },
  });
  assert.equal(JSON.stringify(publicGame).includes("Private local status."), false);
});

function reviewArchiveFixture(commands = 6500) {
  const picture = new Uint8Array(commands * 2 + 1);
  for (let offset = 0; offset < picture.length - 1; offset += 2) {
    picture[offset] = 0xf0;
    picture[offset + 1] = 1;
  }
  picture[picture.length - 1] = 0xff;
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  container.putResource("picture", 1, picture);
  container.putFile("WORDS.TOK", new Uint8Array(52));
  const workspace = writeProjectWorkspace({ "picture:1": picture });
  const review: PendingAgentReview = {
    label: "Review picture",
    messageId: "offer",
    baseRevision: 0,
    baseDocumentId: "a".repeat(64),
    baseCommit: "base",
    base: workspace,
    candidate: workspace,
  };
  const chat: AgentChat = {
    id: "chat",
    title: "Picture",
    provider: "stub",
    model: "stub",
    transcript: [],
    messages: [{ id: "offer", role: "assistant", text: "Review the picture." }],
  };
  const data = {
    projectId: testProjectId("picture-review"),
    title: "Picture review",
    authoredAt: "2026-01-01",
    files: Object.fromEntries(container.files),
    words: [] as [string, number][],
    chats: {
      format: "monotio.agi.chats" as const,
      version: 1 as const,
      active: chat.id,
      chats: [chat],
    },
  };
  return { data, chat, review, workspace };
}

test("a Project backup preserves 100 archived conversations and refuses the 101st before download", async () => {
  const { data } = reviewArchiveFixture(1);
  const history = Array.from({ length: 100 }, (_, i) => ({
    provider: "stub",
    model: String(i),
    transcript: [],
  }));
  const project = { ...data, provider: "stub", model: "m", conversationHistory: history };
  assert.deepEqual(
    (await readGameZip(await buildProjectZip(project))).project?.conversationHistory,
    history,
  );
  history.push({ provider: "stub", model: "100", transcript: [] });
  const offered = structuredClone(history);
  await assert.rejects(
    buildProjectZip(project),
    /up to 100 archived conversations.*Choose Playable game/,
  );
  assert.deepEqual(history, offered);
});

for (const [label, entry, reason] of [
  [
    "unknown provider",
    { provider: "unknown", model: "m", transcript: [] },
    /Unsupported project conversation provider/,
  ],
  [
    "malformed transcript",
    { provider: "stub", model: "m", transcript: [{ role: "system", content: "invalid" }] },
    /only user and assistant/,
  ],
] as const) {
  test(`a Project backup refuses archived conversation with ${label} before download`, async () => {
    const { data } = reviewArchiveFixture(1);
    await assert.rejects(
      buildProjectZip({
        ...data,
        provider: "stub",
        model: "m",
        conversationHistory: [{ ...entry, transcript: [...entry.transcript] }],
      }),
      reason,
    );
  });
}

test("Game and Project downloads enforce the reader's exact encoded GAME.JSON limit", async () => {
  const { data } = reviewArchiveFixture(1);
  const partial = { ...data, title: "雪".repeat(5000) };
  const entries = await readZipEntries(buildPublicGameZip(partial));
  const size = entries.get("GAME.JSON")!.length;
  partial.title += "a".repeat(16383 - size);
  const game = buildPublicGameZip(partial);
  assert.equal((await readZipEntries(game)).get("GAME.JSON")!.length, 16383);
  await readGameZip(game);
  await readGameZip(await buildProjectZip(partial));
  partial.title += "a";
  assert.throws(() => buildPublicGameZip(partial), /GAME.JSON is too large/);
  await assert.rejects(buildProjectZip(partial), /GAME.JSON is too large/);
});

test("a Project download is packed, and opens the same where a browser cannot pack it", async (t) => {
  const data = {
    projectId: testProjectId("packed"),
    title: "Packed",
    authoredAt: "",
    files: { ...Object.fromEntries(createContainer().files), "WORDS.TOK": new Uint8Array(52) },
    words: [] as [string, number][],
    provider: "stub",
    model: "stub",
    transcript: [{ role: "user", content: "Add a lighthouse by the sea. ".repeat(4000) }],
  };
  const packed = await buildProjectZip(data);
  t.mock.method(globalThis, "CompressionStream", function unsupported() {
    throw new TypeError("Unsupported compression format: 'deflate-raw'");
  });
  const stored = await buildProjectZip(data);
  const entries = await readZipEntries(packed);
  assert.deepEqual(entries, await readZipEntries(stored));
  assert.match(new TextDecoder().decode(entries.get("PROJECT.JSON")), /lighthouse/);
  assert.ok(packed.length < stored.length / 10, `${packed.length} of ${stored.length} bytes`);
});

test("a Project backup reopens a pending review with a native picture in both workspaces", async () => {
  const { data, chat, review } = reviewArchiveFixture();
  const withoutReview = await readGameZip(await buildProjectZip(data));
  assert.deepEqual(withoutReview.project?.chats, data.chats);

  chat.pendingReview = review;
  const opened = await readGameZip(await buildProjectZip(data));
  assert.deepEqual(opened.project?.chats, data.chats);
  assert.deepEqual(opened.files, withoutReview.files);
});

test("Project backups preserve base images, retained reviews and captured resource workspaces", async () => {
  const { data, chat, review, workspace } = reviewArchiveFixture(13_000);
  const empty = writeProjectWorkspace({});
  chat.pendingReview = { ...review, base: empty, baseImage: workspace, candidate: empty };
  chat.messages.push(
    {
      id: "retained",
      role: "assistant",
      text: "Review retained.",
      review: { ...review, messageId: "retained", baseImage: workspace },
    },
    {
      id: "read",
      role: "assistant",
      text: "Picture inspected.",
      result: {
        kind: "resources",
        documentId: review.baseDocumentId,
        resources: ["picture:1"],
        snapshot: workspace,
        resourceSnapshots: { "picture:1": workspace },
      },
    },
  );
  assert.deepEqual((await readGameZip(await buildProjectZip(data))).project?.chats, data.chats);
});

test("Project ZIP shares image files across named chats, review versions and captured resources", async () => {
  const { data, chat, review } = reviewArchiveFixture(1);
  function reference(shade: number) {
    const rgba = new Uint8Array(64 * 64 * 4).fill(shade);
    const png = encodePngRgba(64, 64, rgba);
    const changes = traceImageChanges({}, "picture:1", {
      title: "Sky",
      mime: "image/png",
      width: 64,
      height: 64,
      encoded: png,
      rgba,
    });
    const hash = sha256Hex(png);
    return {
      hash,
      workspace: writeProjectWorkspace({
        ...Object.fromEntries(changes.map(({ key, content }) => [key, content!])),
        "picture:1": Uint8Array.of(255),
      }),
    };
  }
  const original = reference(255);
  const proposed = reference(192);
  const pending = {
    ...review,
    base: original.workspace,
    baseImage: original.workspace,
    candidate: proposed.workspace,
  };
  data.chats.chats.push({
    ...chat,
    id: "saved",
    archived: true,
    messages: [
      { id: "offer", role: "assistant", text: "Review", review: pending },
      {
        id: "read",
        role: "assistant",
        text: "Picture",
        result: {
          kind: "resources",
          documentId: review.baseDocumentId,
          resources: ["picture:1"],
          snapshot: original.workspace,
          resourceSnapshots: { "picture:1": proposed.workspace },
        },
      },
    ],
  });
  chat.pendingReview = pending;
  const zip = await buildProjectZip({ ...data, workspace: original.workspace });
  const entries = await readZipEntries(zip);
  const encoded = entries.get("PROJECT.JSON")!;
  assert.ok(encoded.length < 16_384, "image bytes stay outside PROJECT.JSON");
  for (const { hash } of [original, proposed])
    assert.ok(entries.has(`ATTACHMENTS/${hash}.BIN`.toUpperCase()));
  assert.deepEqual((await readGameZip(zip)).project?.chats, data.chats);
  const inline = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 1,
      chats: data.chats,
    }),
  );
  assert.deepEqual(readProjectContext(inline, new Map(), "").chats, data.chats);
  const path = `ATTACHMENTS/${proposed.hash}.BIN`.toUpperCase();
  entries.delete(path);
  assert.throws(() => readProjectContext(encoded, entries, ""), /missing image attachment/i);
  entries.set(path, Uint8Array.of(255));
  assert.throws(() => readProjectContext(encoded, entries, ""), /corrupt image attachment/i);
});

/** Released image records can point to separate encoded PNG and raw RGBA attachments. */
function legacyImageWorkspace(ids: number[]) {
  const documents: Record<string, Uint8Array | string> = { "picture:1": Uint8Array.of(255) };
  const images = Object.fromEntries(
    ids.map((id) => {
      const rgba = Uint8Array.of(id & 255, id >> 8, 0, 255);
      const png = encodePngRgba(1, 1, rgba);
      const encoded = sha256Hex(png);
      const raster = sha256Hex(rgba);
      documents[`attachment:${encoded}`] = png;
      documents[`attachment:${raster}`] = rgba;
      return [
        encoded,
        { title: String(id), mime: "image/png", encoded, raster, width: 1, height: 1 },
      ];
    }),
  );
  documents["images"] = JSON.stringify({
    format: "agi.image-references",
    version: 1,
    images,
    traces: {},
  });
  assert.equal(Object.keys(readImageReferences(documents).images).length, ids.length);
  return writeProjectWorkspace(documents);
}

for (const mainImages of [508, 507]) {
  test(`a Project with ${mainImages} image pairs can back up released inline chat snapshots`, async () => {
    const { data, chat, review } = reviewArchiveFixture(1);
    const workspace = legacyImageWorkspace(Array.from({ length: mainImages }, (_, id) => id));
    const entries = await readZipEntries(await buildProjectZip({ ...data, workspace }));
    assert.equal(entries.size, 8 + mainImages * 2);
    const snapshot = legacyImageWorkspace([0, 508, 509, 510, 511]);
    chat.pendingReview = { ...review, candidate: snapshot };
    chat.messages.push(
      {
        id: "kept",
        role: "assistant",
        text: "Kept",
        review: { ...review, messageId: "kept", candidate: snapshot },
      },
      {
        id: "read",
        role: "assistant",
        text: "Picture",
        result: {
          kind: "resources",
          documentId: review.baseDocumentId,
          resources: ["picture:1"],
          snapshot,
          resourceSnapshots: { "picture:1": snapshot },
        },
      },
    );
    const project = JSON.parse(new TextDecoder().decode(entries.get("PROJECT.JSON")));
    project.chats = data.chats;
    entries.set("PROJECT.JSON", new TextEncoder().encode(JSON.stringify(project)));
    const opened = await readGameZip(
      buildZip(Array.from(entries, ([name, data]) => ({ name, data }))),
    );
    assert.deepEqual(opened.project?.chats, data.chats);
    assert.deepEqual(opened.project?.workspace, workspace);
    const restored = opened.project!.chats!;
    const transcript = restored.chats[0]!.transcript;
    const imageMessage = {
      role: "user",
      content: [
        "data:image/png;base64," +
          Buffer.from(encodePngRgba(1, 1, Uint8Array.of(12, 0, 1, 255))).toString("base64"),
      ],
    };
    // At 507 pairs the ordinary chat image uses one of the two remaining slots.
    if (mainImages === 507) transcript.push(imageMessage);
    const offered = { ...data, ...opened.project, files: opened.files, words: opened.words };
    const zip = await buildProjectZip(offered);
    const saved = await readZipEntries(zip);
    assert.equal(saved.size, 1024);
    const stored = JSON.parse(new TextDecoder().decode(saved.get("PROJECT.JSON")));
    const candidate = stored.chats.chats[0].pendingReview.candidate;
    assert.equal(
      candidate.documents.filter(
        (doc: { content: { type: string } }) => doc.content.type === "attachment",
      ).length,
      mainImages === 508 ? 2 : 3,
    );
    const reopened = await readGameZip(zip);
    assert.deepEqual(reopened.project?.workspace, workspace);
    assert.deepEqual(reopened.project?.chats, restored);
    if (mainImages === 508) {
      transcript.push(imageMessage);
      await assert.rejects(buildProjectZip(offered), /more than 1024 archive entries/);
    }
  });
}

for (const position of [
  "main workspace",
  "pending review",
  "retained review",
  "snapshot",
  "resourceSnapshots",
] as const) {
  test(`legacy inline image attachments in the ${position} must match their document key`, async (t) => {
    const { data, chat, review } = reviewArchiveFixture(1);
    const png = encodePngRgba(1, 1, Uint8Array.of(10, 20, 30, 255));
    const key = `attachment:${sha256Hex(png)}`;
    const image = writeProjectWorkspace({ [key]: png, "picture:1": Uint8Array.of(255) });
    if (position === "pending review") chat.pendingReview = { ...review, baseImage: image };
    if (position === "retained review")
      chat.messages.push({
        id: "kept",
        role: "assistant",
        text: "Review",
        review: { ...review, messageId: "kept", candidate: image },
      });
    if (position === "snapshot" || position === "resourceSnapshots")
      chat.messages.push({
        id: "read",
        role: "assistant",
        text: "Picture",
        result: {
          kind: "resources",
          documentId: review.baseDocumentId,
          resources: ["picture:1"],
          ...(position === "snapshot"
            ? { snapshot: image }
            : { resourceSnapshots: { "picture:1": image } }),
        },
      });
    const envelope = {
      format: "monotio.agi.project",
      version: 1,
      chats: data.chats,
      ...(position === "main workspace" ? { workspace: image } : {}),
    };
    function openInline(content: unknown) {
      return readGameZip(
        buildZip([
          ...Object.entries(data.files).map(([name, data]) => ({ name, data })),
          {
            name: "PROJECT.JSON",
            data: JSON.stringify(envelope, (_, value) =>
              value?.key === key ? { key, content } : value,
            ),
          },
        ]),
      );
    }
    const opened = await openInline({ type: "bytes", bytes: Array.from(png) });
    assert.ok(opened.project);
    const reopened = await readGameZip(
      await buildProjectZip({
        projectId: data.projectId,
        title: data.title,
        authoredAt: data.authoredAt,
        files: opened.files,
        words: opened.words,
        ...opened.project,
      }),
    );
    assert.deepEqual(reopened.project?.workspace, envelope.workspace);
    assert.deepEqual(reopened.project?.chats, data.chats);
    await t.test("one changed byte", async () => {
      const altered = Array.from(png);
      altered[0] = 0;
      await assert.rejects(
        openInline({ type: "bytes", bytes: altered }),
        /bytes differ from their hash/,
      );
    });
    await t.test("text in place of bytes", async () => {
      await assert.rejects(
        openInline({ type: "text", text: "image" }),
        /attachments must contain bytes/,
      );
    });
  });
}

test("chat review attachment fan-out counts inline and shared bytes in every snapshot", async () => {
  const { data, chat, review } = reviewArchiveFixture(1);
  const bytes = encodePngRgba(128, 128, new Uint8Array(128 * 128 * 4).fill(255));
  const hash = sha256Hex(bytes);
  const small = encodePngRgba(1, 1, Uint8Array.of(9, 9, 9, 255));
  const snapshot = writeProjectWorkspace({
    [`attachment:${hash}`]: bytes,
    [`attachment:${sha256Hex(small)}`]: small,
  });
  // 1,020 copies of the large image fit under 64 MiB with 43,864 bytes to spare.
  // Adding the small inline image at every position exceeds that budget.
  chat.messages = Array.from({ length: 340 }, (_, i) => ({
    id: String(i),
    role: "assistant",
    text: "Review",
    review: {
      ...review,
      messageId: String(i),
      base: snapshot,
      baseImage: snapshot,
      candidate: snapshot,
    },
  }));
  const chats = data.chats;
  const entries = [
    ...Object.entries(data.files).map(([name, data]) => ({ name, data })),
    {
      name: "PROJECT.JSON",
      data: JSON.stringify({ format: "monotio.agi.project", version: 1, chats }, (_, doc) =>
        doc?.key === `attachment:${hash}`
          ? { key: doc.key, content: { type: "attachment", hash } }
          : doc,
      ),
    },
    { name: `ATTACHMENTS/${hash}.bin`, data: bytes },
  ];
  await assert.rejects(readGameZip(buildZip(entries)), /chat workspace payloads exceed/);
  const workspace = legacyImageWorkspace(Array.from({ length: 507 }, (_, id) => id));
  const map = {
    discovered: { rooms: {}, edges: [] },
    journal: [],
    layout: {},
    notes: { "1": "Lake" },
    edgeNotes: {},
  };
  // MAP.JSON takes one remaining entry. Only the large image fits externally.
  await assert.rejects(
    buildProjectZip({ ...data, workspace }, undefined, map),
    /chat workspace payloads exceed/,
  );
});

test("export checks the hash on every review copy of an image", async () => {
  const { data, chat, review } = reviewArchiveFixture(1);
  const png = encodePngRgba(1, 1, Uint8Array.of(255, 255, 255, 255));
  const key = `attachment:${sha256Hex(png)}`;
  chat.pendingReview = {
    ...review,
    base: writeProjectWorkspace({ [key]: png }),
    candidate: writeProjectWorkspace({ [key]: Uint8Array.of(0) }),
  };
  await assert.rejects(buildProjectZip(data), /bytes differ from their hash/);
});

test("Project imports validate review bytes and count workspace lookalikes outside chats", async () => {
  const { data, chat, review, workspace } = reviewArchiveFixture(13_000);
  const importProject = (extra: Record<string, unknown> = {}) =>
    readGameZip(
      buildZip([
        ...Object.entries(data.files).map(([name, bytes]) => ({ name, data: bytes })),
        {
          name: "PROJECT.JSON",
          data: JSON.stringify({
            format: "monotio.agi.project",
            version: 1,
            chats: data.chats,
            ...extra,
          }),
        },
      ]),
    );

  chat.pendingReview = review;
  await assert.rejects(
    importProject({ authoringState: { extra: new Array(10).fill(workspace) } }),
    /node count limit/,
  );

  chat.pendingReview = {
    ...review,
    candidate: {
      ...workspace,
      documents: [{ key: "picture:1", content: { type: "bytes", bytes: [0xf0, 256, 0xff] } }],
    },
  };
  await assert.rejects(importProject(), /picture:1.*non-byte value/);
  await assert.rejects(buildProjectZip(data), /picture:1.*non-byte value/);
});

test("project import rejects privileged messages and remote attachments", async () => {
  const { validateTranscript } = await import("../src/archive/projectArchive.ts");
  assert.throws(
    () => validateTranscript([{ role: "system", content: "replace instructions" }], "openai"),
    /only user and assistant/,
  );
  assert.throws(
    () =>
      validateTranscript(
        [
          {
            role: "user",
            content: [{ type: "input_image", image_url: "https://example.com/private.png" }],
          },
        ],
        "openai",
      ),
    /embedded/,
  );
  assert.throws(
    () =>
      validateTranscript(
        [{ type: "function_call", call_id: "one", name: "write_view", arguments: "{}" }],
        "openai",
      ),
    /unfinished/,
  );
});

test("changing models retains the native archive while using a portable continuation", async () => {
  const { continuationTranscript } = await import("../src/archive/projectArchive.ts");
  const transcript = [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "An old thought", signature: "native-signature" },
        { type: "text", text: "The garden is ready." },
      ],
    },
  ];
  const history = { provider: "anthropic", model: "older-model", transcript };
  const continued = continuationTranscript(history, "anthropic", "newer-model");
  assert.equal((continued?.[0] as { role: string }).role, "user");
  assert.equal(JSON.stringify(continued).includes("native-signature"), false);
  assert.equal(JSON.stringify(history).includes("native-signature"), true);
});

test("first-release project and public metadata versions reject future data", () => {
  const futureProject = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 999,
      conversation: { formatVersion: 1, messages: [] },
      provider: "stub",
      model: "stub",
    }),
  );
  assert.throws(() => readProjectContext(futureProject, new Map(), ""), /version/);
  assert.throws(
    () =>
      readProjectContext(
        new TextEncoder().encode(
          JSON.stringify({
            format: "monotio.agi.project",
            version: 1,
            conversation: { formatVersion: 2, messages: [] },
            provider: "stub",
            model: "stub",
          }),
        ),
        new Map(),
        "",
      ),
    /version/,
  );
});

test("readProjectContext bounds depth, missing attachments, attachment fan-out and content budgets", () => {
  const imageHash = "a".repeat(64);
  const imagePath = `IMAGES/${imageHash}.png`;
  const imageBytes = new Uint8Array(256).fill(42);
  const entries = new Map<string, Uint8Array>([[imagePath.toUpperCase(), imageBytes]]);

  // 1. Missing attachment reference fails promptly before restoration
  const missingAttachmentProject = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 1,
      conversation: {
        formatVersion: 1,
        messages: [
          {
            role: "user",
            content: [{ type: "input_image", projectImage: `IMAGES/${"b".repeat(64)}.png` }],
          },
        ],
      },
      provider: "stub",
      model: "stub",
      authoringState: {},
    }),
  );
  assert.throws(
    () => readProjectContext(missingAttachmentProject, entries, ""),
    /A project image attachment is missing/,
  );

  // 2. Excessive nesting depth (> 40) fails promptly
  let nested: unknown = { leaf: "deep" };
  for (let i = 0; i < 45; i++) {
    nested = { child: nested };
  }
  const deepProject = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 1,
      conversation: {
        formatVersion: 1,
        messages: [
          {
            role: "user",
            content: nested,
          },
        ],
      },
      provider: "stub",
      model: "stub",
      authoringState: {},
    }),
  );
  assert.throws(
    () => readProjectContext(deepProject, entries, ""),
    /Project conversation nesting is too deep/,
  );

  // 3. Shared attachment fan-out exceeding content budget fails promptly
  const largeImageBytes = new Uint8Array(100_000).fill(1);
  const largeImagePath = `IMAGES/${"c".repeat(64)}.png`;
  const largeEntries = new Map<string, Uint8Array>([
    [largeImagePath.toUpperCase(), largeImageBytes],
  ]);
  const fanOutMessages = [];
  for (let i = 0; i < 300; i++) {
    fanOutMessages.push({
      role: "user",
      content: [{ type: "input_image", projectImage: largeImagePath }],
    });
  }
  const budgetProject = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 1,
      conversation: {
        formatVersion: 1,
        messages: fanOutMessages,
      },
      provider: "stub",
      model: "stub",
      authoringState: {},
    }),
  );
  assert.throws(
    () => readProjectContext(budgetProject, largeEntries, ""),
    /Project reconstructed size exceeds content budget/,
  );

  // 4. Moderate shared attachment fan-out restores and caches attachment representation
  const validFanOutMessages = [];
  for (let i = 0; i < 10; i++) {
    validFanOutMessages.push({
      role: "user",
      content: [{ type: "input_image", projectImage: imagePath }],
    });
  }
  const validProject = new TextEncoder().encode(
    JSON.stringify({
      format: "monotio.agi.project",
      version: 1,
      conversation: {
        formatVersion: 1,
        messages: validFanOutMessages,
      },
      provider: "stub",
      model: "stub",
      authoringState: {},
    }),
  );
  const context = readProjectContext(validProject, entries, "");
  assert.equal(context.transcript!.length, 10);
  const firstImage = (context.transcript![0] as { content: unknown[] }).content[0];
  const secondImage = (context.transcript![1] as { content: unknown[] }).content[0];
  assert.equal(firstImage, secondImage, "repeated references share the same cached representation");
});

test("project archives carry the world map; published games never do", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const data = {
    projectId: testProjectId("mapped"),
    title: "Mapped",
    authoredAt: "2026-01-01",
    provider: "stub",
    model: "stub",
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
    words: [] as [string, number][],
    transcript: [],
    authoringState: {},
  };
  const map = {
    discovered: { rooms: {}, edges: [] },
    journal: [
      {
        seq: 1,
        session: 1,
        from: null,
        to: 0,
        cause: "boot" as const,
        cycle: 1,
        resourceSet: "r@0",
        scoreDelta: 0,
        gained: [],
        lost: [],
      },
      {
        seq: 2,
        session: 1,
        from: 0,
        to: 2,
        cause: "edge" as const,
        edge: "right" as const,
        cycle: 9,
        resourceSet: "r@0",
        scoreDelta: 3,
        gained: [4],
        lost: [],
      },
    ],
    layout: { "2": { x: 400, y: -170 } },
    notes: { "2": "check the guard timing" },
    edgeNotes: { "0->2:right": "the bridge is out at night" },
  };
  const opened = await readGameZip(await buildProjectZip(data, undefined, map));
  assert.deepEqual(opened.map, map);
  const publicGame = await readGameZip(buildPublicGameZip(data));
  assert.equal(publicGame.map, undefined);
});

test("a project file that claims creative data is refused by name", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const open = (claim: object) =>
    readGameZip(
      buildZip([
        ...[...container.files].map(([name, bytes]) => ({ name, data: bytes })),
        { name: "WORDS.TOK", data: new Uint8Array(52) },
        {
          name: "PROJECT.JSON",
          data: JSON.stringify({ format: "monotio.agi.project", version: 1, ...claim }),
        },
      ]),
    );
  assert.ok((await open({})).project);
  for (const field of ["creative", "creativeWork"])
    await assert.rejects(open({ [field]: { version: 1 } }), /cannot carry creative data/);
});

test("an unreadable MAP.JSON is left out with a warning instead of refusing the import", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const zip = buildZip([
    ...[...container.files].map(([name, bytes]) => ({ name, data: bytes })),
    { name: "WORDS.TOK", data: new Uint8Array(52) },
    {
      name: "PROJECT.JSON",
      data: JSON.stringify({
        format: "monotio.agi.project",
        version: 1,
        provider: "stub",
        model: "stub",
        conversation: { formatVersion: 1, messages: [] },
        authoringState: {},
      }),
    },
    { name: "MAP.JSON", data: "not json" },
  ]);
  const opened = await readGameZip(zip);
  assert.ok(opened.project);
  assert.equal(opened.map, undefined);
  assert.match(opened.mapWarning ?? "", /world map could not be read .* Keep the original ZIP/);
});

test("a corrupt HISTORY.JSON rejects the import and names the file", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const zip = buildZip([
    ...[...container.files].map(([name, bytes]) => ({ name, data: bytes })),
    { name: "WORDS.TOK", data: new Uint8Array(52) },
    {
      name: "PROJECT.JSON",
      data: JSON.stringify({
        format: "monotio.agi.project",
        version: 1,
        provider: "stub",
        model: "stub",
        conversation: { formatVersion: 1, messages: [] },
        authoringState: {},
      }),
    },
    { name: "HISTORY.JSON", data: "not json" },
  ]);
  await assert.rejects(() => readGameZip(zip), /HISTORY\.JSON is not readable/);
});

test("private archive carries edit History; public export omits its commits and blobs", async () => {
  const { ProjectHistory } = await import("../../src/authoring/projectHistory.ts");
  const { writeProjectHistory } = await import("../../src/authoring/projectHistoryCodec.ts");
  const { sha256Hex } = await import("../../src/crypto.ts");
  const { writeProjectWorkspace } = await import("../../src/authoring/projectWorkspace.ts");
  const history = new ProjectHistory(sha256Hex);
  const documents = { "logic:0": "return;" };
  const commit = history.record(documents, {
    label: "Private progress entry",
    origin: "logic",
    author: "creator",
    time: 1,
  })!;
  history.tag("Beginning", commit.id);
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  const data = {
    projectId: testProjectId("edit-history-archive"),
    title: "History",
    authoredAt: "2026-01-01",
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
    words: [] as [string, number][],
    workspace: writeProjectWorkspace(documents),
    projectHistory: writeProjectHistory(history.capture(), sha256Hex),
  };
  const zip = await buildProjectZip(data);
  assert.deepEqual((await readGameZip(zip)).project?.projectHistory, data.projectHistory);
  assert.equal(new TextDecoder().decode(buildPublicGameZip(data)).includes(commit.id), false);
  assert.throws(
    () =>
      readProjectContext(
        new TextEncoder().encode(
          JSON.stringify({
            format: "monotio.agi.project",
            version: 1,
            projectHistory: { ...data.projectHistory, version: 999 },
          }),
        ),
        new Map(),
        "",
      ),
    /history version/i,
  );
});

test("project export imports fragmented caption coverage and the text saved under a large window", async () => {
  const container = createContainer();
  container.putResource("picture", 0, Uint8Array.of(0xff));
  // Vary coverage inside and between cells to exercise the packed fallback.
  const pixels = Array.from({ length: 160 * 168 }, (_, i) => {
    const x = i % 160;
    const y = Math.floor(i / 160);
    return (x + y) % 2 === 0 || (x % 4 === 3 && y % 8 === 0 && (x >> 2) % 2 === 0) ? 3 : 0;
  });
  container.putResource(
    "view",
    1,
    buildView({ loops: [{ cels: [{ width: 160, height: 168, pixels }] }] }),
  );
  const message = Array<string>(15).fill("a".repeat(34)).join("\n");
  container.putResource(
    "logic",
    0,
    assembleLogic(
      `
      if (!isset(f200)) {
        set(f200); configure.screen(0, 23, 24); load.pic(v0); draw.pic(v0); show.pic();
        clear.text.rect(0, 0, 20, 39, 4);
        load.view(1); add.to.pic(1, 0, 0, 0, 167, 15, 4);
        print.at(${JSON.stringify(message)}, 2, 1, 36);
      } return;`,
      { dictionary: new Map() },
    ).payload,
  );
  const host: EngineHost = {
    print() {},
    displayAt() {},
    statusLine() {},
    takeKeys: () => [],
    takeInputLine: () => null,
  };
  const engine = new Engine(container, host);
  engine.tick();
  assert.equal(engine.modalKind, "print");
  const image = engine.autosaveImage();
  assert.ok(image);
  const project = {
    projectId: testProjectId("covered-text"),
    title: "Covered text",
    authoredAt: "2026-01-01",
    words: [],
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
  };
  const autosave: AutosaveRecord = {
    format: "monotio.agi.autosave",
    version: 1,
    image: Buffer.from(image).toString("base64"),
    cycle: 1,
    room: 0,
    savedAt: 1,
    game: {
      installed: false,
      identity: {
        project: project.projectId,
        revision: requireResourceRevision("2".repeat(64)),
      },
    },
  };
  const imported = await readGameZip(await buildProjectZip(project, { saves: {}, autosave }));
  assert.equal(imported.progress?.autosave?.image, autosave.image);
  const resumed = new Engine(container, host);
  resumed.restoreImage(Buffer.from(imported.progress!.autosave!.image, "base64"), {
    preservePresentation: true,
  });
  assert.ok(
    isDeepStrictEqual(resumed.getPresentation(), engine.getPresentation()),
    "the open window and outside text survive",
  );
  engine.ackPrint();
  resumed.ackPrint();
  assert.ok(
    isDeepStrictEqual(resumed.getPresentation(), engine.getPresentation()),
    "closing restores the covered captions",
  );
  engine.tick();
  const uncoveredImage = engine.autosaveImage();
  assert.ok(uncoveredImage);
  assert.match(new TextDecoder().decode(uncoveredImage), /"pixelCover":"[0-9a-f]{8000}"/);
  const uncovered = { ...autosave, image: Buffer.from(uncoveredImage).toString("base64") };
  const fullScreen = await readGameZip(
    await buildProjectZip(project, { saves: {}, autosave: uncovered }),
  );
  assert.equal(fullScreen.progress?.autosave?.image, uncovered.image);

  const rgba = new Uint8Array(320 * 200 * 4);
  const presentation = { ...resumed.getPresentation(), picRow: resumed.displayBase };
  const sample = (x: number) =>
    Array.from(rgba.subarray((24 * 320 + x) * 4, (24 * 320 + x + 1) * 4));
  compositeFrame(presentation, rgba);
  assert.deepEqual(sample(24), [0, 170, 170, 255], "the opaque stamp shows through");
  assert.deepEqual(sample(26), [170, 0, 0, 255], "the adjoining caption background stays red");
  compositeFrame(presentation, rgba, "visual", 0.5, "only");
  assert.deepEqual(
    sample(24),
    [0, 0, 0, 0],
    "the exploded text layer is transparent only at the stamp",
  );
  assert.deepEqual(sample(26), [170, 0, 0, 255]);
});

/** Build an uncompressed stored-deflate RGB PNG (the 1.3.2 format) for archive-rescue tests. */
function legacyStoredRgbPng(width: number, height: number, fillByte: number): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array): number => {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  };
  const adler32 = (bytes: Uint8Array): number => {
    let a = 1;
    let b = 0;
    for (let i = 0; i < bytes.length; i++) {
      a = (a + bytes[i]!) % 65521;
      b = (b + a) % 65521;
    }
    return ((b << 16) | a) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const stride = width * 3;
  const raw = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.fill(fillByte, y * (stride + 1) + 1, (y + 1) * (stride + 1));
    // Vary one pixel per row so the sheets are distinct and non-trivial.
    raw[y * (stride + 1) + 1 + ((y * 3) % stride)] = (fillByte + y) & 0xff;
  }
  const maxBlock = 0xffff;
  const blocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const zlib = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let p = 0;
  zlib[p++] = 0x78;
  zlib[p++] = 0x01;
  for (let i = 0; i < blocks; i++) {
    const start = i * maxBlock;
    const len = Math.min(maxBlock, raw.length - start);
    zlib[p++] = i === blocks - 1 ? 1 : 0;
    zlib[p++] = len & 0xff;
    zlib[p++] = (len >> 8) & 0xff;
    zlib[p++] = ~len & 0xff;
    zlib[p++] = (~len >> 8) & 0xff;
    zlib.set(raw.subarray(start, start + len), p);
    p += len;
  }
  const sum = adler32(raw);
  zlib[p] = (sum >>> 24) & 0xff;
  zlib[p + 1] = (sum >>> 16) & 0xff;
  zlib[p + 2] = (sum >>> 8) & 0xff;
  zlib[p + 3] = sum & 0xff;

  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib),
    chunk("IEND", new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let off = 0;
  for (const part of parts) {
    png.set(part, off);
    off += part.length;
  }
  return png;
}

function pngIdatInflated(png: Uint8Array): Uint8Array {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const idats: Uint8Array[] = [];
  let offset = 8;
  while (offset < png.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...png.subarray(offset + 4, offset + 8));
    if (type === "IDAT") idats.push(png.subarray(offset + 8, offset + 8 + length));
    offset += 12 + length;
  }
  return new Uint8Array(inflateSync(Buffer.concat(idats)));
}

test("project export recompresses large legacy stored-deflate PNGs losslessly and roundtrips", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  // Two 968x608 uncompressed RGB PNGs (~1.77 MB each) mirror a 1.3.2 Genesis transcript.
  const sheetA = legacyStoredRgbPng(968, 608, 0x22);
  const sheetB = legacyStoredRgbPng(968, 608, 0xaa);
  assert.ok(sheetA.length > 1_700_000, `expected legacy sheet > 1.7 MB, got ${sheetA.length}`);
  const tinyPng = encodePngRgba(1, 1, Uint8Array.of(9, 8, 7, 255));
  // Already-compressed PNG over 16 KB (BTYPE != 00) stays byte-identical on export.
  const compressedRgb = new Uint8Array(180 * 180 * 3);
  let prng = 0x51a7b001;
  for (let y = 0; y < 180; y++) {
    for (let x = 0; x < 180; x++) {
      // 4-pixel runs of pseudo-random colours compress under fixed Huffman (BTYPE=01) while staying > 16 KB.
      if ((x & 3) === 0) prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0;
      const off = (y * 180 + x) * 3;
      compressedRgb[off] = (prng >>> 24) & 0x7f;
      compressedRgb[off + 1] = (prng >>> 16) & 0x7f;
      compressedRgb[off + 2] = (prng >>> 8) & 0x7f;
    }
  }
  const { encodePngRgb } = await import("../../src/picture/png.ts");
  const alreadyCompressed = encodePngRgb(180, 180, compressedRgb);
  assert.ok(alreadyCompressed.length > 16_384 && alreadyCompressed.length < 100_000);
  const data = {
    projectId: testProjectId("legacy-132-rescue"),
    title: "Genesis Rescue",
    provider: "gemini",
    model: "gemini-3-pro",
    authoredAt: "2026-01-01",
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
    words: [] as [string, number][],
    transcript: [
      {
        role: "user",
        parts: [
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(sheetA).toString("base64"),
            },
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(sheetB).toString("base64"),
            },
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(tinyPng).toString("base64"),
            },
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(alreadyCompressed).toString("base64"),
            },
          },
        ],
      },
    ],
    authoringState: {},
  };

  const zip = await buildProjectZip(data);
  const entries = await readZipEntries(zip);
  const imageEntries = [...entries.entries()].filter(([name]) => name.startsWith("IMAGES/"));
  assert.equal(imageEntries.length, 4);
  for (const [name, bytes] of imageEntries) {
    assert.ok(
      bytes.length < 100_000,
      `${name} should be compressed well under 100 KB, got ${bytes.length}`,
    );
  }

  const opened = await readGameZip(zip);
  const parts = (opened.project?.transcript as { parts: { inlineData: { data: string } }[] }[])[0]!
    .parts;
  const restoredA = new Uint8Array(Buffer.from(parts[0]!.inlineData.data, "base64"));
  const restoredB = new Uint8Array(Buffer.from(parts[1]!.inlineData.data, "base64"));
  const restoredTiny = new Uint8Array(Buffer.from(parts[2]!.inlineData.data, "base64"));
  const restoredCompressed = new Uint8Array(Buffer.from(parts[3]!.inlineData.data, "base64"));
  assert.deepEqual(pngIdatInflated(restoredA), pngIdatInflated(sheetA));
  assert.deepEqual(pngIdatInflated(restoredB), pngIdatInflated(sheetB));
  assert.deepEqual(restoredTiny, tinyPng, "tiny PNGs stay byte-identical");
  assert.deepEqual(
    restoredCompressed,
    alreadyCompressed,
    "already-compressed PNGs stay byte-identical",
  );
});

test("project export rescues >32 MiB of legacy stored PNGs, deduplicates concurrent copies, preserves private chunks, and charges displayName budget", async () => {
  const container = createContainer();
  container.putResource("logic", 0, assembleLogic("return;", { dictionary: new Map() }).payload);
  // 20 distinct 968x608 stored PNGs (~35.4 MiB total pre-rescue) + duplicate concurrent copy of sheet 0.
  const sheets = Array.from({ length: 20 }, (_, i) =>
    legacyStoredRgbPng(968, 608, (i * 11) & 0xff),
  );
  const rawTotal = sheets.reduce((sum, s) => sum + s.length, 0);
  assert.ok(rawTotal > 32 * 1024 * 1024, `expected >32 MiB raw total, got ${rawTotal}`);

  // Stored PNG with an unknown chunk ("acTL", e.g. APNG animation) must stay byte-identical (not repacked).
  const withPrivateChunk = (() => {
    const base = legacyStoredRgbPng(120, 120, 0x44);
    const iendOffset = base.length - 12;
    const textData = Uint8Array.of(0, 0, 0, 2, 0, 0, 0, 0);
    const chunkBuf = new Uint8Array(12 + textData.length);
    const view = new DataView(chunkBuf.buffer);
    view.setUint32(0, textData.length);
    chunkBuf.set([0x61, 0x63, 0x54, 0x4c], 4);
    chunkBuf.set(textData, 8);
    let crc = 0xffffffff;
    for (const byte of chunkBuf.subarray(4, 8 + textData.length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
    view.setUint32(8 + textData.length, (crc ^ 0xffffffff) >>> 0);
    const combined = new Uint8Array(base.length + chunkBuf.length);
    combined.set(base.subarray(0, iendOffset), 0);
    combined.set(chunkBuf, iendOffset);
    combined.set(base.subarray(iendOffset), iendOffset + chunkBuf.length);
    return combined;
  })();

  const data = {
    projectId: testProjectId("legacy-over-32mb"),
    title: "Over 32MB Rescue",
    provider: "gemini",
    model: "gemini-3-pro",
    authoredAt: "2026-01-01",
    files: { ...Object.fromEntries(container.files), "WORDS.TOK": new Uint8Array(52) },
    words: [] as [string, number][],
    transcript: [
      {
        role: "user",
        parts: [
          ...sheets.map((sheet) => ({
            inlineData: { mimeType: "image/png", data: Buffer.from(sheet).toString("base64") },
          })),
          // Duplicate of sheet 0 processed concurrently inside Promise.all.
          {
            inlineData: { mimeType: "image/png", data: Buffer.from(sheets[0]!).toString("base64") },
          },
          {
            inlineData: {
              mimeType: "image/png",
              data: Buffer.from(withPrivateChunk).toString("base64"),
            },
          },
        ],
      },
    ],
    authoringState: {},
  };

  const zip = await buildProjectZip(data);
  const entries = await readZipEntries(zip);
  const imageEntries = [...entries.entries()].filter(([name]) => name.startsWith("IMAGES/"));
  assert.equal(
    imageEntries.length,
    21,
    "20 unique rescued sheets + 1 private-chunk PNG (duplicate deduplicated)",
  );
  const opened = await readGameZip(zip);
  const parts = (opened.project?.transcript as { parts: { inlineData: { data: string } }[] }[])[0]!
    .parts;
  assert.equal(parts[0]!.inlineData.data, parts[20]!.inlineData.data);
  assert.deepEqual(
    pngIdatInflated(new Uint8Array(Buffer.from(parts[0]!.inlineData.data, "base64"))),
    pngIdatInflated(sheets[0]!),
  );
  assert.deepEqual(
    new Uint8Array(Buffer.from(parts[21]!.inlineData.data, "base64")),
    withPrivateChunk,
    "PNG with private chunk is preserved byte-for-byte",
  );

  // checkProjectArchiveContent charges displayName length on projectImage references against the content budget.
  const { checkProjectArchiveContent } = await import("../src/archive/projectArchiveShared.ts");
  const imageRef = `IMAGES/${"a".repeat(64)}.png`;
  assert.throws(
    () =>
      checkProjectArchiveContent(
        {
          authoringState: {},
          conversation: {
            messages: [
              {
                projectImage: imageRef,
                geminiInlineData: true,
                displayName: "x".repeat(32 * 1024 * 1024 + 1),
              },
            ],
          },
        },
        (name) => (name === imageRef ? 10 : undefined),
      ),
    /content budget/i,
  );
});
