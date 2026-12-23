// Rule: World, Game state, Music, Images, Tests and References change along with other parts,
// and a room the game builds adds to them. An unsaved edit of one merges entry by entry with
// the game's version, so what either side added is kept and no part waits for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mergeDocumentDraft } from "../src/project/projectDocumentMerge.ts";

const json = JSON.stringify;
const merged = (...input: Parameters<typeof mergeDocumentDraft>) => {
  const result = mergeDocumentDraft(...input);
  return { value: JSON.parse(String(result.content)) as unknown, overlap: result.overlap };
};
const flag = (num: number) => ({ kind: "flag", num });

test("without the text an edit was typed over, every entry only one side has is kept", () => {
  assert.deepEqual(
    merged(
      "bindings",
      undefined,
      json({ shared: flag(1), room2: flag(9) }),
      json({ shared: flag(1), mine: flag(30) }),
    ),
    { value: { shared: flag(1), room2: flag(9), mine: flag(30) }, overlap: false },
  );
  assert.deepEqual(
    merged(
      "world",
      undefined,
      json({ rooms: { "1": { title: "Home" }, "2": { title: "Hall" } }, launches: { "2": {} } }),
      json({ rooms: { "1": { title: "My home" } }, launches: { "1": {} } }),
    ),
    {
      // The title differs on both sides and the creator's stays, so the creator is told.
      value: {
        rooms: { "1": { title: "My home" }, "2": { title: "Hall" } },
        launches: { "2": {} },
      },
      overlap: true,
    },
  );
});

test("with the text an edit was typed over, each entry follows the side that changed it", () => {
  const base = json({ shared: flag(1), dropped: flag(2), retired: flag(3) });
  assert.deepEqual(
    merged(
      "bindings",
      { content: base },
      // The game removed `retired` and added `room2`.
      json({ shared: flag(1), dropped: flag(2), room2: flag(9) }),
      // The creator removed `dropped`, renumbered `shared` and added `mine`.
      json({ shared: flag(7), retired: flag(3), mine: flag(30) }),
    ),
    { value: { shared: flag(7), room2: flag(9), mine: flag(30) }, overlap: false },
  );
  assert.deepEqual(
    merged(
      "bindings",
      { content: base },
      json({ shared: flag(5), dropped: flag(2), retired: flag(3) }),
      json({ shared: flag(7), dropped: flag(2), retired: flag(3) }),
    ),
    { value: { shared: flag(7), dropped: flag(2), retired: flag(3) }, overlap: true },
  );
});

test("lists of named tests and references merge item by item", () => {
  const test1 = { name: "Door", room: 1, steps: [{ say: "open door" }] };
  const gameTest = { name: "Hall", room: 2, steps: [] };
  const mine = { name: "Key", room: 1, steps: [] };
  assert.deepEqual(
    merged(
      "tests",
      undefined,
      json({ format: "monotio.agi.tests.v2", tests: [test1, gameTest] }),
      json({ format: "monotio.agi.tests.v2", tests: [{ ...test1, room: 3 }, mine] }),
    ),
    {
      value: { format: "monotio.agi.tests.v2", tests: [{ ...test1, room: 3 }, gameTest, mine] },
      overlap: true,
    },
  );
  assert.deepEqual(
    merged(
      "references",
      { content: json([{ id: "art", brief: "Hall" }]) },
      json([
        { id: "art", brief: "Hall" },
        { id: "new", brief: "Room 2" },
      ]),
      json([{ id: "art", brief: "My hall" }]),
    ),
    {
      value: [
        { id: "art", brief: "My hall" },
        { id: "new", brief: "Room 2" },
      ],
      overlap: false,
    },
  );
  // Two tests with one name cannot be told apart: the creator's list stays whole.
  const twice = json({ format: "monotio.agi.tests.v2", tests: [mine, mine] });
  assert.deepEqual(
    mergeDocumentDraft(
      "tests",
      undefined,
      json({ format: "monotio.agi.tests.v2", tests: [gameTest] }),
      twice,
    ),
    { content: twice, overlap: true },
  );
});

test("music and image records merge by sound number, image and trace target", () => {
  assert.deepEqual(
    merged(
      "music",
      undefined,
      json({ "1": { revision: "a", tempo: 120 }, "2": { revision: "b", tempo: 100 } }),
      json({ "1": { revision: "a", tempo: 90 } }),
    ),
    {
      value: { "1": { revision: "a", tempo: 90 }, "2": { revision: "b", tempo: 100 } },
      overlap: true,
    },
  );
  const image = (title: string) => ({ title, mime: "image/png" });
  const images = (pictures: object, traces: object) =>
    json({ format: "agi.image-references", version: 1, images: pictures, traces });
  assert.deepEqual(
    merged(
      "images",
      undefined,
      images({ aa: image("Hall") }, { "picture:2": { image: "aa" } }),
      images({ bb: image("Mine") }, { "picture:1": { image: "bb" } }),
    ),
    {
      value: {
        format: "agi.image-references",
        version: 1,
        images: { aa: image("Hall"), bb: image("Mine") },
        traces: { "picture:2": { image: "aa" }, "picture:1": { image: "bb" } },
      },
      overlap: false,
    },
  );
});

test("text the game or the creator already has stays byte for byte", () => {
  const game = '{ "room2": {"kind":"flag","num":9},\n  "mine": {"kind":"flag","num":30} }';
  const draft = '{"mine":{"num":30,"kind":"flag"}}';
  assert.deepEqual(mergeDocumentDraft("bindings", undefined, game, draft), {
    content: game,
    overlap: false,
  });
  assert.deepEqual(mergeDocumentDraft("bindings", undefined, undefined, draft), {
    content: draft,
    overlap: false,
  });
});

test("a document that cannot be merged keeps the edit whole and says so", () => {
  const game = json({ room2: flag(9) });
  for (const draft of ["not json", "[]", "7", new Uint8Array([1]), null])
    assert.deepEqual(mergeDocumentDraft("bindings", undefined, game, draft), {
      content: draft,
      overlap: true,
    });
  assert.deepEqual(mergeDocumentDraft("bindings", undefined, "not json", json({ mine: flag(1) })), {
    content: json({ mine: flag(1) }),
    overlap: true,
  });
});
