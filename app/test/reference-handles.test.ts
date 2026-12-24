/**
 * Reference art by handle: what a room build with stored references sends to
 * the provider (a manifest and one contact strip, never the full images), a
 * region the model views with read_reference_image, the note when it never
 * looked, and the character-sheet reference's handles.
 * Provider requests are read from the real OpenAI transport with fetch mocked.
 */
import { endAtPause } from "./async.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import { providerSse } from "../../test/provider-stream.ts";
import { AgentSession } from "../src/agent/agentSession.ts";
import { createAnthropicConversation } from "../src/agent/llmClient.ts";
import { createAgentSessionState } from "../../src/agent/agentState.ts";
import { encodePngRgb } from "../../src/picture/png.ts";
import { referenceArtId } from "../../src/agent/referenceTools.ts";
import {
  normalizeReferences,
  roomReference,
  stageCharacterView,
  type DecodedImage,
  type StoredReference,
} from "../src/references/referenceArt.ts";
import { referenceSource } from "../src/references/referenceHandles.ts";
import { base64ToBytes } from "../src/project/bytes.ts";
import { testProjectId, testRevision } from "./identity.ts";

const IDENTITY = { project: testProjectId("refs"), revision: testRevision("rev-a") };

/** Opaque RGB art: `paint(x, y)` gives each pixel's colour. */
function upload(
  width: number,
  height: number,
  paint: (x: number, y: number) => [number, number, number],
): DecodedImage {
  const rgb = new Uint8Array(width * height * 3);
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const colour = paint(x, y);
      rgb.set(colour, (y * width + x) * 3);
      rgba.set([...colour, 255], (y * width + x) * 4);
    }
  return { width, height, rgba, mime: "image/png", bytes: encodePngRgb(width, height, rgb) };
}

/** Node stand-in for the browser decoder: this repo's stored-deflate RGB PNGs. */
async function decodePng(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  const idat: Uint8Array[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = view.getUint32(offset);
    if (String.fromCharCode(...bytes.subarray(offset + 4, offset + 8)) === "IDAT")
      idat.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const at = y * (width * 3 + 1) + 1 + x * 3;
      rgba.set([raw[at]!, raw[at + 1]!, raw[at + 2]!, 255], (y * width + x) * 4);
    }
  return { width, height, rgba };
}

/** Three stored references: a harbour plate, a forest plate and a pose row. */
function references(): StoredReference[] {
  const harbour = roomReference(
    "ref-harbour",
    3,
    "a harbour at dawn",
    IDENTITY,
    upload(640, 400, (_x, y) => (y < 200 ? [0x55, 0xff, 0xff] : [0, 0, 0xaa])),
  );
  const forest = roomReference(
    "ref-forest",
    4,
    "dark forest",
    IDENTITY,
    upload(320, 200, (x) => (x < 160 ? [0, 0xaa, 0] : [0xaa, 0x55, 0])),
  );
  const hero = stageCharacterView(
    "ref-hero",
    0,
    "red jacket",
    IDENTITY,
    [
      {
        facing: "right",
        decoded: upload(64, 12, (x, y) =>
          x % 16 >= 5 && x % 16 < 11 && y >= 2 ? [0xff, 0x55, 0x55] : [0xff, 0, 0xff],
        ),
      },
    ],
    { poses: 4, celHeight: 10, symmetric: true },
  );
  return [harbour, forest, hero];
}

function sessionWith(
  config: ConstructorParameters<typeof AgentSession>[0],
  stored = references(),
  onEvent: ConstructorParameters<typeof AgentSession>[1] = () => {},
): AgentSession {
  const session = new AgentSession(config, onEvent, createAgentSessionState());
  session.setRuntime({
    referenceArt: async (attached) => referenceSource(stored, attached, decodePng),
  });
  return session;
}

interface Body {
  input: Record<string, unknown>[];
  tool_choice?: { tools: { name: string }[] };
}

/** A provider that plays `replies` in order, recording each request body. */
function scriptProvider(t: TestContext, replies: Record<string, unknown>[][]): Body[] {
  const bodies: Body[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Body);
    const output = replies[bodies.length - 1] ?? [];
    return new Response(providerSse("openai", { id: `r${bodies.length}`, output }), {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  return bodies;
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: "function_call",
  call_id: id,
  name,
  arguments: JSON.stringify(args),
});

/** Every image block in a request's input, as its PNG width and height. */
function imageSizes(value: unknown): { width: number; height: number }[] {
  const sizes: { width: number; height: number }[] = [];
  JSON.stringify(value, (_key, item: unknown) => {
    if (typeof item === "string" && item.startsWith("data:image/png;base64,")) {
      const png = base64ToBytes(item.slice("data:image/png;base64,".length));
      const view = new DataView(png.buffer);
      sizes.push({ width: view.getUint32(16), height: view.getUint32(20) });
    }
    return item;
  });
  return sizes;
}

const MODEL = { provider: "openai", apiKey: "test-placeholder", model: "gpt-6-sol" } as const;

test("a room build lists the references with one strip, and views a region", async (t) => {
  const stored = references();
  const ids = stored.flatMap((reference) =>
    reference.images.map((image) => referenceArtId(base64ToBytes(image.png))),
  );
  const bodies = scriptProvider(t, [
    [
      call("v1", "read_reference_image", {
        id: ids[0],
        size: "full",
        region: { x: 0, y: 180, w: 32, h: 40 },
        grid: true,
      }),
    ],
  ]);
  const session = sessionWith(MODEL, stored);
  await assert.rejects(
    endAtPause(session, session.handle({ op: "room", context: { room: 3, from: 1 } })),
  );

  const first = bodies[0]!;
  const request = JSON.stringify(first.input);
  for (const id of ids) assert.match(request, new RegExp(`${id} · `), `manifest line for ${id}`);
  assert.match(request, /Room plate · room 3 · 640x400 · blue 50%, light cyan 50% · attached/);
  assert.match(request, /Cel sheet, right-facing row · view 0 · 64x12/);
  // No full image: only the contact strip, three 64-pixel tiles and a 4-pixel gutter.
  assert.deepEqual(imageSizes(first.input), [{ width: 3 * 64 + 4 * 4, height: 64 + 2 * 4 }]);
  assert.ok(first.tool_choice!.tools.some((tool) => tool.name === "read_reference_image"));

  // The region comes back enlarged by floor(512 / 40) = 12: 384x480.
  const second = bodies[1]!;
  const output = second.input.find((item) => item["type"] === "function_call_output");
  assert.deepEqual(imageSizes(output), [{ width: 32 * 12, height: 40 * 12 }]);
  assert.match(JSON.stringify(output), /Colours here: blue 50%, light cyan 50%/);
});

for (const looks of [true, false])
  test(`the log ${looks ? "has no note" : "notes it"} when a room's art was ${looks ? "viewed" : "never viewed"}`, async (t) => {
    const stored = references();
    const harbour = referenceArtId(base64ToBytes(stored[0]!.images[0]!.png));
    const room = [
      call("logic", "write_logic", { room: 3, source: "return;" }),
      call("picture", "write_picture", { room: 3, source: "vis 1\nfill 0,0\nend" }),
    ];
    const view = { id: harbour, size: "small", region: null, grid: null };
    scriptProvider(t, [
      looks ? [call("view", "read_reference_image", view), ...room] : room,
      [call("done", "finish", { testReasons: null })],
    ]);
    const notes: unknown[] = [];
    const session = sessionWith(MODEL, stored, (_kind, message, data) => {
      if (/was not viewed/.test(message))
        notes.push((data as { unviewedReferences: string[] }).unviewedReferences);
    });
    await session.handle({ op: "room", context: { room: 3, from: 1 } });
    assert.deepEqual(notes, looks ? [] : [[harbour]]);
  });

test("every room the AI writes is told which reference art the game has", async (t) => {
  const bodies = scriptProvider(t, []);
  const session = sessionWith(MODEL);
  for (const room of [11, 12]) {
    bodies.length = 0;
    await assert.rejects(
      endAtPause(session, session.handle({ op: "room", context: { room, from: 1 } })),
    );
    const request = JSON.stringify(bodies[0]!.input);
    assert.match(request, /art-[0-9a-f]{10} · Room plate · room 3/, `room ${room} lists the art`);
    assert.deepEqual(imageSizes(bodies[0]!.input), [{ width: 208, height: 72 }]);
  }
});

test("stored references keep their handles through storage, and the pose row is one of them", async () => {
  const stored = references();
  const source = referenceSource(stored, ["ref-hero"], decodePng)!;
  const again = referenceSource(
    normalizeReferences(JSON.parse(JSON.stringify(stored))),
    [],
    decodePng,
  )!;
  assert.deepEqual(
    again.art.map((art) => art.id),
    source.art.map((art) => art.id),
    "ids come from the stored bytes, not the record",
  );
  const hero = source.art[2]!;
  assert.equal(hero.label, "Cel sheet, right-facing row");
  assert.deepEqual(hero.target, { kind: "view", num: 0 });
  assert.equal(hero.attached, true);
  assert.equal(source.art[0]!.attached, false);
  // The staged VIEW the sheet converted to is untouched by the handle.
  assert.equal(stored[2]!.staged?.num, 0);
  // The same bytes in a second record share one handle.
  const copy = { ...stored[0]!, id: "ref-copy", target: 9 };
  assert.equal(referenceSource([...stored, copy], [], decodePng)!.art.length, 3);
});

test("the Anthropic transcript keeps a viewed reference on later user messages", async (t) => {
  const requests: { messages: unknown[] }[] = [];
  t.mock.method(globalThis, "fetch", async (_input: unknown, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    return new Response(
      providerSse("anthropic", {
        id: String(requests.length),
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const caption =
    "Reference art-0123456789 viewed at small (256x160 of 640x400). art-0123456789 · Room plate";
  const viewed = {
    role: "user",
    content: [
      {
        type: "tool_result",
        tool_use_id: "t1",
        is_error: false,
        content: [
          { type: "text", text: "{}" },
          { type: "text", text: caption },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
        ],
      },
    ],
  };
  const conversation = createAnthropicConversation(
    { provider: "anthropic", model: "gpt-6-sol", apiKey: "placeholder" },
    [
      { role: "user", content: "Look at the harbour." },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "t1", name: "read_reference_image", input: {} }],
      },
      viewed,
      { role: "assistant", content: [{ type: "text", text: "Seen." }] },
    ],
  );
  await conversation.sendUserMessage("Anything else?");
  await conversation.sendUserMessage("Once more.");
  // The earlier messages are byte-identical in both requests: the second
  // request extends the first, so its cached prefix holds.
  assert.deepEqual(requests[1]!.messages.slice(0, 5), requests[0]!.messages);
  assert.deepEqual(requests[1]!.messages[2], viewed);
});
