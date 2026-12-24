import assert from "node:assert/strict";
import { test } from "node:test";
import { historyVersions } from "../src/studio/workspace/historyVersions.ts";

const labels = {
  bindings: {
    first_room: { kind: "logic", num: 1 },
    hero: { kind: "view", num: 0 },
    chime: { kind: "sound", num: 1 },
  },
};
function version(label: string, changed: string[], parent: string | null = "earlier") {
  return { id: `${label} ${changed.join()}`, parent, label, changed, time: 5 };
}
function described(...args: Parameters<typeof version>) {
  const { title, parts } = historyVersions([version(...args)], labels)[0]!;
  return { title, parts };
}

test("a version saved while editing is named by the parts it changed", () => {
  assert.deepEqual(described("Update game", ["logic:1"]), {
    title: "first_room · LOGIC 1",
    parts: "",
  });
  assert.deepEqual(described("Update game", ["inventory", "logic:1", "view:0"]), {
    title: "first_room · LOGIC 1, hero · VIEW 0, and Objects",
    parts: "",
  });
  assert.equal(described("Update", ["words"]).title, "Words");
});

test("a long list names two parts and counts the rest", () => {
  assert.equal(
    described("Update game", ["bindings", "logic:1", "logic:12", "view:0", "words", "world"]).title,
    "first_room · LOGIC 1, LOGIC 12, and 3 more",
  );
});

test("a sound is named once, without the notes it was written from", () => {
  assert.equal(described("Update game", ["music", "sound:1"]).title, "chime · SOUND 1");
  assert.equal(described("Update game", ["music"]).title, "Music");
});

test("Restore, Agent and launch versions keep their label and list the parts beside it", () => {
  assert.deepEqual(described("Restore", ["logic:1", "words"]), {
    title: "Restore",
    parts: "first_room · LOGIC 1 and Words",
  });
  assert.deepEqual(described("AI: Add a lamp", ["inventory", "world"]), {
    title: "AI: Add a lamp",
    parts: "Objects",
  });
  assert.deepEqual(described("Edit launches", ["world"]), { title: "Edit launches", parts: "" });
});

test("the first version is the whole game, so it lists no parts", () => {
  assert.deepEqual(described("Opened", ["inventory", "logic:0", "logic:1", "words"], null), {
    title: "Opened",
    parts: "",
  });
});

test("the newest version comes first", () => {
  assert.deepEqual(
    historyVersions([version("Opened", [], null), version("Update game", ["words"])], labels).map(
      (entry) => entry.title,
    ),
    ["Words", "Opened"],
  );
});
