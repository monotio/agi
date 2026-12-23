/** Unsaved edits are kept, shown and cleared part by part. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { partBaseOf } from "../src/project/projectPartDraftRule.ts";

const records = installIndexedDbFixture();

function journal() {
  const entries = new Map<string, string>();
  return {
    get length() {
      return entries.size;
    },
    key(index: number) {
      return [...entries.keys()][index] ?? null;
    },
    getItem(key: string) {
      return entries.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      entries.set(key, value);
    },
    removeItem(key: string) {
      entries.delete(key);
    },
  };
}

/** A game whose parts and whole-game identity change together, as the saved project does. */
function game(parts: Record<string, ProjectContent>) {
  const documents = new Map(Object.entries(parts));
  let revision = 0;
  return {
    image: () => `game-${revision}`,
    read: (key: string) => documents.get(key),
    /** A change made outside the edits: a room the AI wrote, or an applied Agent edit. */
    change(key: string, content: ProjectContent | undefined) {
      if (content === undefined) documents.delete(key);
      else documents.set(key, content);
      revision++;
    },
  };
}

function open(
  projectId: string,
  storage: ReturnType<typeof journal>,
  saved: ReturnType<typeof game>,
) {
  return openProjectDrafts({
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
  });
}

const row = (projectId: string, key: string) =>
  records.get(`part-drafts/${projectId}/${key}`) as
    { content: ProjectContent | null; basePart?: string | null; baseImage?: string } | undefined;

test("an unsaved edit remembers the part it was typed over", async () => {
  const projectId = "parts-remember";
  const saved = game({ "logic:1": "original", notes: "plan" });
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "typed" }]);
    drafts.stage([{ key: "logic:1", content: "typed more" }]);
    drafts.stage([{ key: "view:4", content: Uint8Array.of(1) }]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("original"));
    assert.equal(row(projectId, "logic:1")?.content, "typed more");
    assert.equal(row(projectId, "view:4")?.basePart, null, "the game has no VIEW 4 yet");
    assert.deepEqual(drafts.waiting(), []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("an edit typed over one already in the game remembers the game as it now stands", async () => {
  const projectId = "parts-after-update";
  const saved = game({ "logic:1": "original" });
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "applied" }]);
    // Update put the edit in the game; the save and its cleanup are still on their way.
    saved.change("logic:1", "applied");
    drafts.stage([{ key: "logic:1", content: "applied and more" }]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("applied"));
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("Update clears the parts it applied and leaves every other edit's record", async () => {
  const projectId = "parts-update-clear";
  const storage = journal();
  const saved = game({ "logic:1": "original", notes: "plan" });
  const drafts = open(projectId, storage, saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "typed" }]);
    drafts.stage([{ key: "notes", content: "kept for later" }]);
    await drafts.flush();
    const version = drafts.editVersion();
    saved.change("logic:1", "typed");
    await drafts.clear(version, undefined, ["logic:1"]);
    assert.equal(row(projectId, "logic:1"), undefined);
    assert.equal(row(projectId, "notes")?.content, "kept for later");
    assert.deepEqual(drafts.changes(), [{ key: "notes", content: "kept for later" }]);
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "notes", content: "kept for later" }]);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});
