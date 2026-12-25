// Rule: World, Game state, Music, Images, Tests and References change along with other parts,
// and a room the game builds adds to them. An unsaved edit of one merges entry by entry with
// the game's version, so what either side added is kept and no part waits for it.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { mergeDocumentDraft } from "../src/project/projectDocumentMerge.ts";

const json = JSON.stringify;
const merged = (...input: Parameters<typeof mergeDocumentDraft>) => {
  const result = mergeDocumentDraft(...input);
  return { value: JSON.parse(String(result.content)) as unknown, overlap: result.overlap };
};
const flag = (num: number) => ({ kind: "flag", num });
const variable = (num: number) => ({ kind: "variable", num });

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

test("over a game that lost the document, an edit keeps the fields that make it one", () => {
  const world = (...rooms: string[]) => ({
    rooms: Object.fromEntries(rooms.map((num) => [num, { title: num }])),
    facts: { weather: "rain" },
    quests: {},
  });
  const tests = (...names: string[]) => ({
    format: "monotio.agi.tests.v2",
    tests: names.map((name) => ({ name })),
  });
  for (const [key, before, draft] of [
    ["world", world("1"), world("1", "2")],
    ["tests", tests("a"), tests("a", "b")],
  ] as const)
    assert.deepEqual(merged(key, { content: json(before) }, undefined, json(draft)).value, draft);
  // A name is an entry, not a field: the game took it back and the creator left it alone.
  const names = [{ content: json({ old: flag(1) }) }, undefined] as const;
  assert.deepEqual(merged("bindings", ...names, json({ old: flag(1), mine: flag(2) })), {
    value: { mine: flag(2) },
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

// Rule: an entry whose fields only make sense together travels whole. A name's kind and number
// are one binding, so a merge never binds a name to a slot that neither side chose.
test("a binding both sides changed stays the creator's whole, and says so", () => {
  const base = json({ door: flag(40) });
  assert.deepEqual(
    merged("bindings", { content: base }, json({ door: flag(41) }), json({ door: variable(40) })),
    { value: { door: variable(40) }, overlap: true },
  );
});

/** What each document is made of: every part of it that stands or falls as one, by its place. */
function wholes(key: string, text: string | undefined): Record<string, string> {
  const found: Record<string, string> = {};
  if (text === undefined) return found;
  const add = (place: string, value: unknown) => (found[place] = json(value));
  const each = (value: unknown, visit: (name: string, entry: never) => void) =>
    Object.entries((value ?? {}) as Record<string, never>).forEach(([name, entry]) =>
      visit(name, entry),
    );
  const document = JSON.parse(text) as Record<string, unknown>;
  if (key === "bindings" || key === "music")
    each(document, (name, entry) => add(name, Object.entries(entry).sort()));
  else if (key === "tests")
    for (const entry of document["tests"] as { name: string }[])
      add(entry.name, Object.entries(entry).sort());
  else if (key === "references")
    for (const entry of document as unknown as { id: string }[])
      add(entry.id, Object.entries(entry).sort());
  else if (key === "images")
    for (const list of ["images", "traces"])
      each(document[list], (name, entry) => add(`${list}/${name}`, Object.entries(entry).sort()));
  else {
    each(
      document["rooms"],
      (
        room,
        entry: { title: string; titleIsDefault?: true; description: string; exits: object },
      ) => {
        add(`rooms/${room}/title`, [entry.title, entry.titleIsDefault === true]);
        add(`rooms/${room}/description`, entry.description);
        each(entry.exits, (way, to) => add(`rooms/${room}/exits/${way}`, to));
      },
    );
    each(document["facts"], (name, entry) => add(`facts/${name}`, entry));
    each(document["quests"], (name, entry) => add(`quests/${name}`, Object.entries(entry).sort()));
  }
  return found;
}

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const some = <T>(entry: fc.Arbitrary<T>) =>
  fc.dictionary(pick("a", "b", "c"), entry, { maxKeys: 3 });
const listed = <T>(name: string, entry: fc.Arbitrary<T>) =>
  some(entry).map((entries) =>
    Object.entries(entries).map(([id, fields]) => ({ [name]: id, ...fields })),
  );
const DOCUMENTS: Record<string, fc.Arbitrary<unknown>> = {
  bindings: some(
    fc.record(
      { kind: pick("flag", "variable", "object"), num: pick(40, 41, 42), logic: pick(1, 2) },
      { requiredKeys: ["kind", "num"] },
    ),
  ),
  music: some(fc.record({ revision: pick("r1", "r2", "r3"), tempo: pick(60, 90, 120) })),
  tests: listed(
    "name",
    fc.record({
      room: pick(1, 2, 3),
      spawnX: pick(null, 10, 20),
      spawnY: pick(null, 100, 120),
      steps: pick([], [{ say: "open door" }], [{ say: "look" }, { walk: "east" }]),
      expect: pick(null, { room: 2 }, { object: { view: 1 } }),
    }),
  ).map((tests) => ({ format: "monotio.agi.tests.v2", tests })),
  references: listed(
    "id",
    fc.record({
      label: pick("Room plate", "Cel sheet"),
      target: fc.record({ kind: pick("picture", "view"), num: pick(1, 2) }),
      note: pick("", "mine"),
    }),
  ),
  images: fc
    .record({
      images: some(
        fc.record({ title: pick("Hall", "Cave"), mime: pick("image/png", "image/gif") }),
      ),
      traces: some(fc.record({ image: pick("a", "b"), x: pick(0, 8), y: pick(0, 8) })),
    })
    .map((lists) => ({ format: "agi.image-references", version: 1, ...lists })),
  world: fc.record({
    rooms: some(
      fc.record(
        {
          title: pick("Room 1", "Hall", "Cave"),
          titleIsDefault: fc.constant(true),
          description: pick("", "Dark.", "Bright."),
          exits: fc.dictionary(pick("north", "east"), pick(1, 2, 3)),
        },
        { requiredKeys: ["title", "description", "exits"] },
      ),
    ),
    facts: some(pick("yes", "no", "maybe")),
    quests: some(
      fc.record(
        {
          description: pick("Find it", "Open it"),
          requires: pick([], ["key"], ["key", "lamp"]),
          completedFlag: pick("done", "won"),
        },
        { requiredKeys: ["description", "requires"] },
      ),
    ),
  }),
};

// Rule: a merge only ever chooses. Each part of a document that stands or falls as one comes
// whole from the game, from the creator's edit or from the text the edit was typed over.
for (const [key, document] of Object.entries(DOCUMENTS))
  test(`every merged entry of ${key} is the game's, the creator's or the earlier one, whole`, async () => {
    // fast-check reports a failed property through the promise it returns.
    await fc.assert(
      fc.property(fc.option(document, { nil: undefined }), document, document, (b, n, l) => {
        const base = b === undefined ? undefined : json(b);
        const result = mergeDocumentDraft(
          key,
          base === undefined ? undefined : { content: base },
          json(n),
          json(l),
        );
        const sides = [base, json(n), json(l)].map((text) => wholes(key, text));
        const made = wholes(key, String(result.content));
        for (const place of new Set([made, ...sides].flatMap(Object.keys)))
          assert.ok(
            sides.some((side) => side[place] === made[place]),
            `${place}: ${made[place]} is none of ${sides.map((side) => side[place]).join(" | ")}`,
          );
      }),
      { numRuns: 400 },
    );
  });
