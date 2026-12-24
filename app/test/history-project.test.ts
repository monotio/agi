import assert from "node:assert/strict";
import { test } from "node:test";
import { NAMED_DOCUMENTS } from "../../src/authoring/projectDocumentKey.ts";
import { historyProjectDocuments } from "../src/history/historyProject.ts";

test("rewind restores native source while retaining project attachments and authoring documents", () => {
  const attachment = Uint8Array.of(1, 2, 3);
  const saved = {
    "logic:1": "future",
    "picture:99": Uint8Array.of(255),
    images: "image metadata",
    [`attachment:${"a".repeat(64)}`]: attachment,
    notes: "My notes",
    world: "My rooms",
    tests: "My tests",
    music: "My score",
    references: "My references",
  };
  const recorded = { "logic:1": "original", inventory: "[]" };
  assert.deepEqual(historyProjectDocuments(recorded, saved), {
    "logic:1": "original",
    inventory: "[]",
    images: "image metadata",
    [`attachment:${"a".repeat(64)}`]: attachment,
    notes: "My notes",
    world: "My rooms",
    tests: "My tests",
    music: "My score",
    references: "My references",
  });
});
test("Resume from here keeps every kind of document that a play recording leaves out", () => {
  const saved = Object.fromEntries(Object.keys(NAMED_DOCUMENTS).map((key) => [key, `My ${key}`]));
  const recorded = Object.fromEntries(
    Object.entries(NAMED_DOCUMENTS)
      .filter(([, type]) => type !== "metadata")
      .map(([key]) => [key, saved[key]!]),
  );
  assert.deepEqual(historyProjectDocuments(recorded, saved), saved);
});
test("legacy recorded authoring documents keep their recorded values", () => {
  assert.equal(
    historyProjectDocuments({ images: "recorded" }, { images: "saved" })["images"],
    "recorded",
  );
});
