import assert from "node:assert/strict";
import test from "node:test";
import {
  compileCapturedResource,
  capturedResourceDocuments,
  reviewText,
} from "../src/agent/agentResultPreview.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { derivedLogicSource } from "../src/studio/logic/logicWorkspace.ts";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";

test("a malformed captured dependency does not hide valid sibling native bytes", () => {
  const picture = Uint8Array.of(0xff);
  const captured = { "logic:1": "if (", words: "[ unfinished", "picture:7": picture };
  const preview = compileCapturedResource(captured, "picture:7", PROFILES["2.936"]);
  assert.deepEqual(preview?.getResource("picture", 7), picture);
  assert.equal(preview?.getResource("logic", 1), null);
  assert.equal(compileCapturedResource(captured, "logic:1", PROFILES["2.936"]), undefined);
  assert.deepEqual(picture, Uint8Array.of(0xff));
});

test("a review shows unfinished text of a one-line part as it is", () => {
  for (const key of ["bindings", "world", "words", "inventory"]) {
    const text = '{ "lamp_lit": { "kind": "flag"';
    assert.equal(reviewText(key, text, {}, PROFILES["2.936"]), text);
  }
});

test("captured image references retain their trace targets and immutable attachments", async () => {
  const { resourceRenderingDependencies } = await import("../src/agent/agentResults.ts");
  const { traceImageChanges } = await import("../../src/creative/imageOperations.ts");
  const { encodePngRgba } = await import("../../src/creative/composite.ts");
  const rgba = Uint8Array.of(0, 0, 255, 255);
  const image = {
    title: "Blue",
    mime: "image/png",
    width: 1,
    height: 1,
    rgba,
    encoded: encodePngRgba(1, 1, rgba),
  };
  const base = { "picture:7": "end", "logic:2": "if (" };
  const changes = traceImageChanges(base, "picture:7", image);
  const documents = {
    ...base,
    ...Object.fromEntries(changes.map(({ key, content }) => [key, content!])),
  };
  const captured = resourceRenderingDependencies(documents, "images");
  assert.equal(captured["picture:7"], "end");
  assert.equal(captured["logic:2"], undefined);
  assert.ok(Object.keys(captured).some((key) => key.startsWith("attachment:")));
  const preview = compileCapturedResource(captured, "images", PROFILES["2.936"]);
  assert.deepEqual(preview?.getResource("picture", 7), Uint8Array.of(0xff));
  const other = {
    ...image,
    title: "Red",
    rgba: Uint8Array.of(255, 0, 0, 255),
    encoded: encodePngRgba(1, 1, Uint8Array.of(255, 0, 0, 255)),
  };
  const extended: Record<string, ProjectContent> = { ...documents, "picture:8": "end" };
  for (const change of traceImageChanges(extended, "picture:8", other))
    extended[change.key] = change.content!;
  const scoped = resourceRenderingDependencies(extended, "picture:7");
  assert.deepEqual(scoped, resourceRenderingDependencies(documents, "picture:7"));
  assert.equal(scoped["picture:8"], undefined);
  const { readImageReferences } = await import("../../src/creative/imageAttachments.ts");
  const references = readImageReferences(scoped);
  assert.deepEqual(Object.keys(references.traces), ["picture:7"]);
  assert.equal(Object.keys(references.images).length, 1);
  assert.equal(Object.values(scoped).filter((content) => content instanceof Uint8Array).length, 1);
  assert.equal(resourceRenderingDependencies(extended, "view:3")["images"], undefined);
  const untraced = resourceRenderingDependencies(extended, "picture:9");
  assert.deepEqual(readImageReferences(untraced).images, {});
  assert.deepEqual(readImageReferences(untraced).traces, {});
  assert.equal(
    Object.values(untraced).filter((content) => content instanceof Uint8Array).length,
    0,
  );
});

test("resource snapshots validate their own content and preserve legacy snapshot fallback", async () => {
  const { readAgentChats } = await import("../../src/agent/chats.ts");
  const { writeProjectWorkspace } = await import("../../src/authoring/projectWorkspace.ts");
  const snapshot = writeProjectWorkspace({ "logic:0": "return;" });
  const result = {
    kind: "resources" as const,
    documentId: "a".repeat(64),
    resources: ["logic:0"],
    snapshot,
  };
  const store = {
    format: "monotio.agi.chats",
    version: 1,
    active: "chat",
    chats: [
      {
        id: "chat",
        title: "Captured",
        provider: "stub",
        model: "stub",
        transcript: [],
        messages: [{ id: "reply", role: "assistant", text: "Captured", result }],
      },
    ],
  };
  assert.equal(capturedResourceDocuments(result, "logic:0")["logic:0"], "return;");
  const perResource = {
    ...result,
    snapshot: undefined,
    resourceSnapshots: { "logic:0": writeProjectWorkspace({ "logic:0": "print(1); return;" }) },
  };
  const loaded = readAgentChats(
    JSON.parse(
      JSON.stringify({
        ...store,
        chats: [
          {
            ...store.chats[0],
            messages: [{ ...store.chats[0]!.messages[0], result: perResource }],
          },
        ],
      }),
    ),
  );
  const captured = loaded.chats[0]!.messages[0]!.result;
  if (captured?.kind !== "resources") assert.fail("Missing loaded resource capture");
  assert.equal(capturedResourceDocuments(captured, "logic:0")["logic:0"], "print(1); return;");
  for (const resourceSnapshots of [
    [],
    { "logic:1": snapshot },
    { "logic:0": writeProjectWorkspace({ words: "[]" }) },
    {},
  ]) {
    assert.throws(
      () =>
        readAgentChats({
          ...store,
          chats: [
            {
              ...store.chats[0],
              messages: [
                { ...store.chats[0]!.messages[0], result: { ...perResource, resourceSnapshots } },
              ],
            },
          ],
        }),
      /captured resource/,
    );
  }
});

test("a review reads an imported LOGIC's bytes as the editor shows them", () => {
  const profile = PROFILES["2.936"];
  const words = '[["look",10]]';
  const payload = assembleLogic('if (said("look")) { print("A carrot patch."); } return;', {
    dictionary: new Map([["look", 10]]),
  }).payload;
  const text = reviewText("logic:16", payload, { words }, profile)!;
  assert.equal(text, derivedLogicSource(payload, "2.936", [["look", 10]]).source);
  assert.match(text, /said\("look"\)/);
  assert.equal(reviewText("logic:16", "return;", { words }, profile), "return;");
  assert.equal(reviewText("picture:1", payload, { words }, profile), undefined);
  assert.equal(reviewText("logic:16", undefined, { words }, profile), undefined);
});

test("a review shows each entry of the Game state, World, Words and Objects on its own line", () => {
  const lines = (key: string, content: unknown) =>
    reviewText(key, JSON.stringify(content), {}, PROFILES["2.936"])!.split("\n");
  const gate = { kind: "flag", num: 60 };
  assert.deepEqual(lines("bindings", { gate, lamp: { kind: "flag", num: 61 } }), [
    "{",
    '  "gate": { "kind": "flag", "num": 60 },',
    '  "lamp": { "kind": "flag", "num": 61 }',
    "}",
  ]);
  const room = { title: "Meadow", description: "A {green} meadow.\nIt is windy.", exits: {} };
  const world = lines("world", { rooms: { 1: room }, facts: {} });
  assert.ok(world.includes('      "title": "Meadow",'));
  assert.ok(world.includes('      "description": "A {green} meadow.\\nIt is windy.",'));
  assert.deepEqual(lines("notes", "one"), ['"one"']);
  const words = [
    ["look", 10],
    ["take", 11],
  ];
  assert.deepEqual(lines("words", words), ["[", '  [ "look", 10 ],', '  [ "take", 11 ]', "]"]);
  assert.deepEqual(lines("inventory", [{ name: "lamp", startingRoom: 1 }]), [
    "[",
    '  { "name": "lamp", "startingRoom": 1 }',
    "]",
  ]);
});
