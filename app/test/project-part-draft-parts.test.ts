/** Unsaved edits are kept, shown and cleared part by part. */
import { partSourceCompiles } from "../src/project/projectWorkingImage.ts";
import { keptEditsNotice } from "../src/studio/workspace/workspacePending.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { initialPlace, memoryStorage as journal } from "./storageFixture.ts";
import { openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import { partBaseOf } from "../src/project/projectPartDraftRule.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { createContainer } from "../../src/container/container.ts";

const records = installIndexedDbFixture();

/** A game whose parts and whole-game identity change together, as the saved project does. */
function game(parts: Record<string, ProjectContent>) {
  const documents = new Map(Object.entries(parts));
  let revision = 0;
  return {
    image: () => `game-${revision}`,
    place: () => ({ version: revision ? `version-${revision}` : null, next: undefined }),
    read: (key: string) => documents.get(key),
    /** A change made outside the edits: a room the AI wrote, or an applied Agent edit. */
    change(key: string, content: ProjectContent | undefined) {
      if (content === undefined) documents.delete(key);
      else documents.set(key, content);
      revision++;
    },
    /** The game as it stands, for the store to compare before and after a change. */
    capture() {
      const frozen = new Map(documents);
      return {
        documentId: `game-${revision}`,
        world: frozen.get("world"),
        read: (key: string) => frozen.get(key),
      };
    },
    /** The saved project as another page finds it. */
    copy() {
      const other = game(Object.fromEntries(documents));
      other.restore(revision);
      return other;
    },
    restore(to: number) {
      revision = to;
    },
  };
}

/** Change the game while the edits are open, as an applied Agent edit or an Update does. */
function changeLive(
  drafts: ReturnType<typeof openProjectDrafts>,
  saved: ReturnType<typeof game>,
  changes: Record<string, ProjectContent | undefined>,
  applied?: readonly string[],
  pressed?: number,
) {
  const before = saved.capture();
  const revision = Number(before.documentId.slice(5));
  for (const [key, content] of Object.entries(changes)) saved.change(key, content);
  // One change to the game, however many parts it touched.
  saved.restore(revision + 1);
  drafts.rebase(before, saved.capture(), applied, pressed);
}

/** Rows as version 1.3.3 saved them: the whole game's identity and nothing about the part. */
function storeReleasedRows(
  projectId: string,
  baseImage: string,
  parts: Record<string, ProjectContent | string>,
) {
  const manifest = `part-drafts/${projectId}`;
  records.set(manifest, {
    projectId: manifest,
    format: "monotio.agi.part-drafts",
    version: 1,
    keys: Object.keys(parts).sort(),
  });
  for (const [key, content] of Object.entries(parts))
    records.set(`${manifest}/${key}`, {
      projectId: `${manifest}/${key}`,
      format: "monotio.agi.part-draft",
      version: 1,
      key,
      lifetime: "initial",
      receipt: `released-${key}`,
      parent: null,
      baseImage,
      editVersion: 1,
      content,
    });
}

const contents = (changes: readonly { key: string; content: ProjectContent | null }[]) =>
  Object.fromEntries(changes.map(({ key, content }) => [key, content]));

function open(
  projectId: string,
  storage: ReturnType<typeof journal>,
  saved: ReturnType<typeof game>,
) {
  return openProjectDrafts({
    place: saved.place,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
  });
}

const row = (projectId: string, key: string) =>
  records.get(`part-drafts/${projectId}/${key}`) as
    | {
        content: ProjectContent | null;
        basePart?: string | null;
        baseImage?: string;
        renumber?: { commit: string; applied: boolean };
      }
    | undefined;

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

// The journeys below are the ones that locked a project in 1.3.3. Each ends with the creator
// still editing and saving.
test("an unsaved edit in LOGIC 1 survives a room the AI builds, and the project stays editable", async () => {
  const projectId = "parts-generated-room";
  const storage = journal();
  const saved = game({ "logic:1": "original", world: '{"rooms":{"1":{}}}' });
  const editing = open(projectId, storage, saved);
  await editing.ready;
  editing.stage([{ key: "logic:1", content: "typed" }]);
  await editing.flush();
  editing.dispose();
  // Play wrote a new room into the saved game without going through the edits.
  saved.change("logic:2", "generated room");
  saved.change("picture:2", "generated picture");
  saved.change("world", '{"rooms":{"1":{},"2":{}}}');

  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.equal(reopened.isBlocked(), false);
    assert.deepEqual(reopened.status().waiting, []);
    assert.deepEqual(reopened.status().overlapping, []);
    assert.equal(reopened.status().error, "");
    assert.deepEqual(reopened.changes(), [{ key: "logic:1", content: "typed" }]);
    reopened.stage([{ key: "logic:1", content: "typed again" }]);
    await reopened.flush();
    assert.equal(row(projectId, "logic:1")?.content, "typed again");
    assert.equal(row(projectId, "logic:1")?.baseImage, saved.image());
    const version = reopened.editVersion();
    changeLive(reopened, saved, { "logic:1": "typed again" }, ["logic:1"]);
    await reopened.clear(version, undefined, ["logic:1"]);
    assert.deepEqual(reopened.changes(), []);
    assert.equal(row(projectId, "logic:1"), undefined);
  } finally {
    reopened.dispose();
  }
});

test("a character typed and taken back leaves nothing pending when the game changes", async () => {
  const projectId = "parts-typed-back";
  const storage = journal();
  const saved = game({ "logic:1": "original" });
  const editing = open(projectId, storage, saved);
  await editing.ready;
  editing.stage([{ key: "logic:1", content: "originalx" }]);
  editing.stage([{ key: "logic:1", content: "original" }]);
  await editing.flush();
  editing.dispose();
  saved.change("logic:2", "generated room");

  const elsewhere = open(projectId, storage, saved);
  await elsewhere.ready;
  assert.equal(elsewhere.status().error, "");
  assert.deepEqual(elsewhere.status().waiting, []);
  // The record equals the game, so the workspace counts no change for it.
  assert.deepEqual(elsewhere.changes(), [{ key: "logic:1", content: saved.read("logic:1") }]);
  elsewhere.dispose();

  // The game then changes that very part: the record holds nothing of the creator's.
  saved.change("logic:1", "an Agent edit");
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.equal(reopened.status().error, "");
    assert.deepEqual(reopened.status().waiting, []);
    assert.deepEqual(reopened.changes(), []);
    reopened.stage([{ key: "logic:1", content: "an Agent edit, then mine" }]);
    assert.equal(reopened.undo(), true);
    assert.deepEqual(reopened.changes(), [{ key: "logic:1", content: "an Agent edit" }]);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("a project that 1.3.3 locked opens with every edit still there", async () => {
  const projectId = "parts-released-lock";
  const saved = game({
    "logic:1": "original",
    "logic:3": "same as the game",
    notes: "plan",
    world: '{"rooms":{"1":{}}}',
  });
  storeReleasedRows(projectId, saved.image(), {
    "logic:1": "typed in 1.3.3",
    "logic:3": "same as the game",
    world: '{"rooms":{"1":{"title":"Hall"}}}',
  });
  saved.change("logic:2", "generated room");
  saved.change("world", '{"rooms":{"1":{},"2":{}}}');

  const storage = journal();
  const opened = open(projectId, storage, saved);
  try {
    await opened.ready;
    assert.equal(opened.isBlocked(), false, "no part of the project is read-only");
    assert.equal(opened.status().error, "");
    // 1.3.3 kept no record of LOGIC 1 as it was, so the creator is asked which version to keep.
    assert.deepEqual(opened.waiting(), [{ key: "logic:1", content: "typed in 1.3.3" }]);
    // The world has no editor of its own: the title the creator gave room 1 and the room
    // the game built are both in it.
    assert.deepEqual(opened.status().overlapping, []);
    assert.deepEqual(contents(opened.changes()), {
      "logic:3": "same as the game",
      world: '{"rooms":{"1":{"title":"Hall"},"2":{}}}',
    });
    assert.equal(row(projectId, "logic:1")?.content, "typed in 1.3.3", "opening rewrites nothing");
    assert.equal(row(projectId, "logic:1")?.baseImage, "game-0");
    opened.stage([{ key: "notes", content: "still editable" }]);
    await opened.flush();
    assert.equal(row(projectId, "notes")?.content, "still editable");
    assert.equal(row(projectId, "logic:1")?.content, "typed in 1.3.3");
  } finally {
    opened.dispose();
  }
  const again = open(projectId, storage, saved);
  try {
    await again.ready;
    assert.deepEqual(again.waiting(), [{ key: "logic:1", content: "typed in 1.3.3" }]);
    assert.equal(contents(again.changes())["notes"], "still editable");
    await again.clear();
    assert.equal(row(projectId, "logic:1"), undefined, "Discard also takes the waiting edit");
  } finally {
    again.dispose();
  }
});

test("a row saved by 1.3.3 over the game as it still stands is an ordinary edit", async () => {
  const projectId = "parts-released-current";
  const saved = game({ "logic:1": "original" });
  storeReleasedRows(projectId, saved.image(), { "logic:1": "typed in 1.3.3" });
  const opened = open(projectId, journal(), saved);
  try {
    await opened.ready;
    assert.deepEqual(opened.status().waiting, []);
    assert.deepEqual(opened.changes(), [{ key: "logic:1", content: "typed in 1.3.3" }]);
    // The next keystroke records the part, so a room built later leaves the edit alone.
    opened.stage([{ key: "logic:1", content: "typed in 1.3.4" }]);
    await opened.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("original"));
    await opened.clear();
  } finally {
    opened.dispose();
  }
});

test("a damaged remembered part reads as unknown and never makes the project read-only", async () => {
  const projectId = "parts-damaged-base";
  const saved = game({ "logic:1": "original", notes: "plan" });
  storeReleasedRows(projectId, saved.image(), { "logic:1": "typed", notes: "plan" });
  for (const key of ["logic:1", "notes"])
    Object.assign(records.get(`part-drafts/${projectId}/${key}`) as object, {
      basePart: "not a hash",
    });
  saved.change("logic:2", "generated room");
  const opened = open(projectId, journal(), saved);
  try {
    await opened.ready;
    assert.equal(opened.isBlocked(), false);
    assert.equal(opened.status().error, "");
    assert.deepEqual(opened.waiting(), [{ key: "logic:1", content: "typed" }]);
    assert.deepEqual(opened.changes(), [{ key: "notes", content: "plan" }]);
    await opened.clear();
  } finally {
    opened.dispose();
  }
});

test("a part changed in the game and in an edit waits while the rest of the project works", async () => {
  const projectId = "parts-both-changed";
  const storage = journal();
  const saved = game({ "logic:1": "original", notes: "plan" });
  const editing = open(projectId, storage, saved);
  await editing.ready;
  editing.stage([{ key: "logic:1", content: "my edit" }]);
  await editing.flush();
  editing.dispose();
  saved.change("logic:1", "the game's edit");

  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.equal(reopened.isBlocked(), false);
    assert.equal(reopened.status().error, "");
    assert.deepEqual(reopened.status().waiting, ["logic:1"]);
    assert.deepEqual(reopened.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.deepEqual(reopened.changes(), [], "Update has nothing of the waiting part to apply");

    // Typing over the waiting part would replace the edit it holds.
    assert.throws(
      () => reopened.stage([{ key: "logic:1", content: "typed over it" }]),
      /Choose which LOGIC 1 to keep first/,
    );
    assert.throws(
      () =>
        reopened.stageTransaction([
          { key: "notes", content: "with it" },
          { key: "logic:1", content: "typed over it" },
        ]),
      /Choose which LOGIC 1 to keep first/,
    );
    assert.deepEqual(reopened.changes(), []);

    reopened.stage([{ key: "notes", content: "new plan" }]);
    await reopened.flush();
    const version = reopened.editVersion();
    changeLive(reopened, saved, { notes: "new plan" }, ["notes"]);
    await reopened.clear(version, undefined, ["notes"]);
    assert.equal(row(projectId, "notes"), undefined);
    assert.equal(row(projectId, "logic:1")?.content, "my edit", "Update left the waiting edit");
    assert.deepEqual(reopened.waiting(), [{ key: "logic:1", content: "my edit" }]);
  } finally {
    reopened.dispose();
  }
  const again = open(projectId, storage, saved);
  try {
    await again.ready;
    assert.deepEqual(again.waiting(), [{ key: "logic:1", content: "my edit" }]);
    // The game returning to the text the edit was typed over ends the wait.
    changeLive(again, saved, { "logic:1": "original" });
    assert.deepEqual(again.waiting(), []);
    assert.deepEqual(again.changes(), [{ key: "logic:1", content: "my edit" }]);
    await again.clear();
  } finally {
    again.dispose();
  }
});

test("an applied Agent edit leaves an open edit of the same part waiting, and Undo cannot replace it", async () => {
  const projectId = "parts-live-both";
  const storage = journal();
  const saved = game({ "logic:1": "original", notes: "plan" });
  const drafts = open(projectId, storage, saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "notes", content: "new plan" }]);
    drafts.stage([{ key: "logic:1", content: "my edit" }]);
    changeLive(drafts, saved, { "logic:1": "the Agent's edit" });
    assert.deepEqual(drafts.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.deepEqual(drafts.changes(), [{ key: "notes", content: "new plan" }]);
    // This store has no earlier version to undo. Use the same fallback as the session.
    assert.equal(drafts.undo(undefined, drafts.next("undo") === "version"), true);
    assert.deepEqual(contents(drafts.changes())["notes"], "plan", "Undo steps over the question");
    assert.equal(drafts.status().canUndo, false);
    assert.deepEqual(drafts.waiting(), [{ key: "logic:1", content: "my edit" }]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.content, "my edit");
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("original"));
    assert.equal(row(projectId, "notes")?.baseImage, saved.image());
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), [{ key: "logic:1", content: "my edit" }]);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("after a reopen Undo takes back the open part's edit first, with the parts made along with it", async () => {
  const projectId = "parts-reopen-undo";
  const storage = journal();
  const saved = game({ "logic:1": "original", "picture:1": "sky", notes: "plan", bindings: "{}" });
  const before = open(projectId, storage, saved);
  await before.ready;
  before.stage([{ key: "picture:1", content: "blue sky" }]);
  before.stageTransaction([
    { key: "logic:1", content: "my edit" },
    { key: "bindings", content: '{"mine":{"kind":"flag","num":41}}' },
  ]);
  before.stage([{ key: "notes", content: "new plan" }]);
  const edits = contents(before.changes());
  await before.flush();
  before.dispose();

  const drafts = open(projectId, storage, saved);
  try {
    await drafts.ready;
    assert.equal(drafts.status().canUndo, true);
    assert.equal(drafts.undo("logic:1"), true);
    assert.deepEqual(contents(drafts.changes()), {
      ...edits,
      "logic:1": "original",
      bindings: "{}",
    });
    drafts.stage([{ key: "picture:1", content: "red sky" }]);
    assert.equal(drafts.undo("notes"), true, "a step of this visit goes first");
    assert.equal(contents(drafts.changes())["picture:1"], "blue sky");
    assert.equal(drafts.undo("notes"), true);
    assert.equal(contents(drafts.changes())["notes"], "plan");
    assert.equal(drafts.undo("notes"), true, "another part's edit still waits");
    assert.equal(contents(drafts.changes())["picture:1"], "sky");
    assert.equal(drafts.status().canUndo, false);
    assert.equal(drafts.undo("notes"), false);
    while (drafts.status().canRedo) drafts.redo();
    assert.deepEqual(contents(drafts.changes()), {
      ...edits,
      "logic:1": "original",
      bindings: "{}",
      "picture:1": "red sky",
    });
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("an applied Agent edit replaces text the creator typed and took back", async () => {
  const projectId = "parts-live-taken-back";
  const saved = game({ "logic:1": "original" });
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "originalx" }]);
    drafts.stage([{ key: "logic:1", content: "original" }]);
    drafts.endTyping();
    changeLive(drafts, saved, { "logic:1": "the Agent's edit" });
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(drafts.changes(), [], "nothing hides the Agent's edit");
    drafts.stage([{ key: "logic:1", content: "the Agent's edit and mine" }]);
    assert.deepEqual(drafts.changes(), [{ key: "logic:1", content: "the Agent's edit and mine" }]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("the Agent's edit"));
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

for (const saveLanded of [false, true])
  test(`an edit Update put in the game stays recorded until the game save is durable (${saveLanded ? "save landed" : "save refused"})`, async () => {
    const projectId = `parts-update-durable-${saveLanded}`;
    const storage = journal();
    const saved = game({ "logic:1": "original" });
    const stored = saved.copy();
    const drafts = open(projectId, storage, saved);
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "my edit" }]);
    await drafts.flush();
    // Update applies the edit to the running game. Its save has not been confirmed.
    changeLive(drafts, saved, { "logic:1": "my edit" }, ["logic:1"]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.content, "my edit", "the record outlives the apply");
    drafts.dispose();

    if (saveLanded) stored.change("logic:1", "my edit");
    const reopened = open(projectId, storage, stored);
    try {
      await reopened.ready;
      assert.equal(reopened.status().error, "");
      assert.deepEqual(reopened.status().waiting, []);
      assert.deepEqual(reopened.changes(), [{ key: "logic:1", content: "my edit" }]);
      assert.equal(row(projectId, "logic:1")?.content, "my edit");
      await reopened.clear();
    } finally {
      reopened.dispose();
    }
  });

test("typing that continued while Update ran stays an ordinary edit of the updated game", async () => {
  const projectId = "parts-update-typing";
  const storage = journal();
  const saved = game({ "logic:1": "original" });
  const drafts = open(projectId, storage, saved);
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: "applied" }]);
  const version = drafts.editVersion();
  drafts.stage([{ key: "logic:1", content: "applied and more" }]);
  changeLive(drafts, saved, { "logic:1": "applied" }, ["logic:1"]);
  assert.deepEqual(drafts.waiting(), []);
  assert.deepEqual(drafts.changes(), [{ key: "logic:1", content: "applied and more" }]);
  await drafts.clear(version, undefined, ["logic:1"]);
  assert.deepEqual(drafts.changes(), [{ key: "logic:1", content: "applied and more" }]);
  await drafts.flush();
  drafts.dispose();
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), []);
    assert.deepEqual(reopened.changes(), [{ key: "logic:1", content: "applied and more" }]);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("Undo pressed after Update, before its save is confirmed, stays a pending change", async () => {
  const projectId = "parts-update-undo";
  const storage = journal();
  const saved = game({ "logic:1": "original" });
  const drafts = open(projectId, storage, saved);
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: "applied" }]);
  const version = drafts.editVersion();
  changeLive(drafts, saved, { "logic:1": "applied" }, ["logic:1"]);
  assert.equal(drafts.undo(), true);
  await drafts.clear(version, undefined, ["logic:1"]);
  assert.deepEqual(drafts.changes(), [{ key: "logic:1", content: "original" }]);
  await drafts.flush();
  drafts.dispose();
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "logic:1", content: "original" }]);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

// Each row is one write the page can close after. Whatever the saved game then holds, the
// creator's text is in the game, an ordinary edit, or a waiting edit.
const journey = [
  "typing",
  "the edit's record",
  "a room the AI built",
  "the record on the new game",
  "Update applying the edit",
  "the record of the applied edit",
  "a refused cleanup",
  "the cleanup",
] as const;
for (const [last, name] of journey.entries())
  for (const stored of ["first game", "game with the room", "updated game"] as const) {
    if (last >= 6 && stored !== "updated game") continue;
    test(`closing after ${name} loses nothing when storage holds the ${stored}`, async (t) => {
      const projectId = `parts-close-${last}-${stored.replaceAll(" ", "-")}`;
      const storage = journal();
      const saved = game({ "logic:1": "original" });
      const drafts = open(projectId, storage, saved);
      await drafts.ready;
      let version = 0;
      const steps = [
        () => drafts.stage([{ key: "logic:1", content: "my edit" }]),
        () => drafts.flush(),
        () => changeLive(drafts, saved, { "logic:2": "generated room" }),
        () => drafts.flush(),
        () => {
          version = drafts.editVersion();
          changeLive(drafts, saved, { "logic:1": "my edit" }, ["logic:1"]);
        },
        () => drafts.flush(),
        async () => {
          const set = records.set.bind(records);
          const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
            if (key === `part-drafts/${projectId}`) throw new Error("cleanup refused");
            return set(key, value);
          });
          await assert.rejects(drafts.clear(version, undefined, ["logic:1"]), /cleanup refused/);
          refuse.mock.restore();
        },
        () => drafts.clear(version, undefined, ["logic:1"]),
      ];
      for (const step of steps.slice(0, last + 1)) await step();
      drafts.dispose();

      const found = game({ "logic:1": "original" });
      if (stored !== "first game") found.change("logic:2", "generated room");
      if (stored === "updated game") found.change("logic:1", "my edit");
      const reopened = open(projectId, storage, found);
      try {
        await reopened.ready;
        assert.equal(reopened.isBlocked(), false);
        assert.equal(reopened.status().error, "");
        const kept = [...reopened.changes(), ...reopened.waiting()].some(
          ({ key, content }) => key === "logic:1" && content === "my edit",
        );
        assert.ok(kept || found.read("logic:1") === "my edit", "the creator's text is gone");
        if (stored !== "updated game") assert.ok(kept, "the game never got the edit");
        await reopened.flush();
        await reopened.clear();
      } finally {
        reopened.dispose();
      }
    });
  }

test("a remix carries each edit's remembered part and any edit that waits", async () => {
  const storage = journal();
  const sourceId = "parts-remix-source";
  const remixId = "parts-remix-copy";
  const saved = game({ "logic:1": "original", notes: "plan" });
  const source = open(sourceId, storage, saved);
  await source.ready;
  source.stage([{ key: "logic:1", content: "my edit" }]);
  source.stage([{ key: "notes", content: "new plan" }]);
  changeLive(source, saved, { "logic:1": "the game's edit" });
  await source.flush();
  assert.deepEqual(source.waiting(), [{ key: "logic:1", content: "my edit" }]);

  const remix = openProjectDrafts({
    place: saved.place,
    projectId: remixId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
    transferFrom: source,
  });
  try {
    // The copy has both before it reads its own storage.
    assert.deepEqual(remix.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.deepEqual(remix.changes(), [{ key: "notes", content: "new plan" }]);
    await remix.ready;
    await remix.flush();
    assert.deepEqual(remix.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.deepEqual(remix.changes(), [{ key: "notes", content: "new plan" }]);
    assert.equal(row(remixId, "logic:1")?.content, "my edit");
    assert.equal(row(remixId, "logic:1")?.basePart, partBaseOf("original"));
    assert.equal(row(remixId, "notes")?.basePart, partBaseOf("plan"));
    assert.equal(row(sourceId, "logic:1"), undefined, "the original keeps no second copy");
    // The first Update in the copy clears what it applied and leaves the waiting edit.
    changeLive(remix, saved, { notes: "new plan" }, ["notes"]);
    await remix.clear(0, undefined, ["notes"]);
    assert.deepEqual(remix.changes(), []);
    assert.deepEqual(remix.waiting(), [{ key: "logic:1", content: "my edit" }]);
  } finally {
    remix.dispose();
    source.dispose();
  }
  const reopened = open(remixId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.deepEqual(reopened.changes(), []);
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("a remix carries an edit saved by 1.3.3 over an older game", async () => {
  const storage = journal();
  const sourceId = "parts-remix-released";
  const remixId = "parts-remix-released-copy";
  const saved = game({ "logic:1": "original" });
  storeReleasedRows(sourceId, saved.image(), { "logic:1": "typed in 1.3.3" });
  saved.change("logic:2", "generated room");
  const source = open(sourceId, storage, saved);
  await source.ready;
  const remix = openProjectDrafts({
    place: saved.place,
    projectId: remixId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
    transferFrom: source,
  });
  try {
    await remix.ready;
    await remix.flush();
    assert.equal(remix.isBlocked(), false);
    assert.deepEqual(remix.waiting(), [{ key: "logic:1", content: "typed in 1.3.3" }]);
    assert.equal(row(remixId, "logic:1")?.content, "typed in 1.3.3");
    await remix.clear();
  } finally {
    remix.dispose();
    source.dispose();
  }
});

for (const edited of ["old number", "new number"] as const)
  test(`Change number carries an edit at the ${edited} and it reopens as an ordinary edit`, async () => {
    const projectId = `parts-renumber-${edited.replace(" ", "-")}`;
    const storage = journal();
    const saved = game({ "logic:1": "room one", notes: "plan" });
    const operation = {
      from: "logic:1",
      to: "logic:2",
      commit: "move",
      before: saved.image(),
      after: "game-1",
    };
    const savedHistory = {
      cursor: operation.commit,
      commits: [
        {
          id: operation.commit,
          parent: null,
          label: "Change number",
          origin: "logic" as const,
          author: "creator" as const,
          time: 0,
          documents: {},
          changed: [operation.from, operation.to],
        },
      ],
    };
    const input = {
      place: saved.place,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: saved.image,
      read: saved.read,
    };
    const drafts = openProjectDrafts(input);
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "room one, edited" }]);
    drafts.stage([{ key: "notes", content: "new plan" }]);
    const version = drafts.editVersion();
    await drafts.prepareRenumber(operation, version);
    // The number change applies every edit and moves LOGIC 1 to LOGIC 2.
    changeLive(
      drafts,
      saved,
      { "logic:1": undefined, "logic:2": "room one, edited", notes: "new plan" },
      ["logic:1", "logic:2", "notes"],
    );
    assert.equal(saved.image(), operation.after);
    // The creator keeps typing while the number change saves.
    const later = edited === "old number" ? operation.from : operation.to;
    drafts.stage([{ key: later, content: "typed during the save" }]);
    drafts.stage([{ key: "notes", content: "newer plan" }]);
    await drafts.clear(version, operation);
    const expected = { "logic:2": "typed during the save", notes: "newer plan" };
    assert.deepEqual(contents(drafts.changes()), expected);
    assert.deepEqual(drafts.waiting(), []);
    await drafts.flush();
    drafts.dispose();

    // A room built afterwards changes the game around the moved edit.
    saved.change("logic:3", "generated room");
    const reopened = openProjectDrafts({ ...input, savedHistory });
    try {
      await reopened.ready;
      assert.equal(reopened.isBlocked(), false);
      assert.equal(reopened.status().error, "");
      assert.deepEqual(reopened.waiting(), []);
      assert.deepEqual(contents(reopened.changes()), expected);
      await reopened.clear();
    } finally {
      reopened.dispose();
    }
  });

test("the notice names each part with two versions and each merged document", () => {
  assert.equal(keptEditsNotice([], []), "");
  assert.equal(
    keptEditsNotice(["logic:1"], []),
    "LOGIC 1 changed in the game after your unsaved edit. Choose the version to keep.",
  );
  assert.equal(
    keptEditsNotice(["logic:1", "notes"], ["world"]),
    "LOGIC 1 and Notes changed in the game after your unsaved edits. Choose a version for each. World changed in the game and in your unsaved edit. Your version is kept where the two differ.",
  );
});

// An edit stored by 1.3.3 names no part of its own. The app then knows that the two versions
// differ, and does not claim that the game changed the part.
test("the notice does not say a part changed when only a difference is known", () => {
  assert.equal(
    keptEditsNotice(["logic:1"], [], ["logic:1"]),
    "LOGIC 1 has two versions: the game's and your unsaved edit. Choose the version to keep.",
  );
  assert.equal(
    keptEditsNotice(["logic:1", "logic:2", "notes"], [], ["logic:1", "logic:2"]),
    "Notes changed in the game after your unsaved edit. LOGIC 1 and LOGIC 2 each have two versions: the game's and your unsaved edit. Choose a version for each.",
  );
});

test("the store tells a part the game changed from one that only differs", async () => {
  const projectId = "parts-unknown-base";
  const saved = game({ "logic:1": "original", "logic:2": "second" });
  storeReleasedRows(projectId, "0".repeat(64), { "logic:1": "typed in 1.3.3" });
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    assert.deepEqual(drafts.status().waiting, ["logic:1"]);
    assert.deepEqual(drafts.status().unknown, ["logic:1"]);
    drafts.stage([{ key: "logic:2", content: "my second" }]);
    changeLive(drafts, saved, { "logic:2": "the game's second" });
    assert.deepEqual(drafts.status().waiting.toSorted(), ["logic:1", "logic:2"]);
    assert.deepEqual(drafts.status().unknown, ["logic:1"], "LOGIC 2 is known to have changed");
    drafts.choose("logic:1", "edit");
    assert.deepEqual(drafts.status().unknown, []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

// World, Game state and the other documents without an editor change along with other parts.
// They merge with the game's version and never wait, so the creator can go on typing.
const flag = (num: number) => ({ kind: "flag", num });
/** Build the game with its unsaved edits applied, as Update does. */
function compiles(
  saved: ReturnType<typeof game>,
  edits: readonly { key: string; content: ProjectContent | null }[],
): void {
  const documents: Record<string, ProjectContent> = {};
  for (const key of ["logic:0", "logic:1", "logic:2", "bindings", "world"]) {
    const content = saved.read(key);
    if (content !== undefined) documents[key] = content;
  }
  for (const { key, content } of edits)
    if (content === null) delete documents[key];
    else documents[key] = content;
  compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
}

test("a room built while Game state has an unsaved edit leaves the creator typing, and every name resolves", async () => {
  const projectId = "parts-documents-live";
  const storage = journal();
  const saved = game({
    "logic:0": "return;",
    "logic:1": "return;",
    bindings: JSON.stringify({ door_open: flag(40) }),
  });
  const drafts = open(projectId, storage, saved);
  try {
    await drafts.ready;
    // Naming a flag edits LOGIC 1 and Game state together.
    drafts.stageTransaction([
      { key: "logic:1", content: "set(mine); return;" },
      { key: "bindings", content: JSON.stringify({ door_open: flag(40), mine: flag(41) }) },
    ]);
    // The game builds room 2, which brings a name of its own.
    changeLive(drafts, saved, {
      "logic:2": "set(room2); return;",
      bindings: JSON.stringify({ door_open: flag(40), room2: flag(42) }),
    });
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(drafts.status().overlapping, []);
    assert.deepEqual(JSON.parse(String(contents(drafts.changes())["bindings"])), {
      door_open: flag(40),
      room2: flag(42),
      mine: flag(41),
    });
    compiles(saved, drafts.changes());
    assert.throws(
      () =>
        compiles(saved, [
          { key: "bindings", content: JSON.stringify({ door_open: flag(40), mine: flag(41) }) },
        ]),
      /room2/,
      "the room's name is missing without the merge",
    );
    // The creator names another flag in LOGIC 1.
    drafts.stageTransaction([
      { key: "logic:1", content: "set(mine); set(more); return;" },
      {
        key: "bindings",
        content: JSON.stringify({
          door_open: flag(40),
          room2: flag(42),
          mine: flag(41),
          more: flag(43),
        }),
      },
    ]);
    compiles(saved, drafts.changes());
    await drafts.flush();
    assert.equal(row(projectId, "bindings")?.basePart, partBaseOf(saved.read("bindings")));
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), []);
    compiles(saved, reopened.changes());
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("World and Game state edits saved by 1.3.3 keep what a new room added", async () => {
  const projectId = "parts-documents-released";
  const saved = game({
    "logic:0": "return;",
    "logic:1": "return;",
    bindings: JSON.stringify({ door_open: flag(40) }),
    world: JSON.stringify({ rooms: { "1": { title: "Home" } }, facts: {}, quests: {} }),
  });
  const releasedBindings = JSON.stringify({ door_open: flag(40), mine: flag(41) });
  storeReleasedRows(projectId, saved.image(), {
    bindings: releasedBindings,
    world: JSON.stringify({ rooms: { "1": { title: "My home" } }, facts: {}, quests: {} }),
  });
  saved.change("logic:2", "set(room2); return;");
  saved.change("bindings", JSON.stringify({ door_open: flag(40), room2: flag(42) }));
  saved.change(
    "world",
    JSON.stringify({
      rooms: { "1": { title: "Home" }, "2": { title: "Hall" } },
      facts: {},
      quests: {},
    }),
  );
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    assert.equal(drafts.isBlocked(), false);
    assert.deepEqual(drafts.waiting(), []);
    const pending = contents(drafts.changes());
    assert.deepEqual(JSON.parse(String(pending["bindings"])), {
      door_open: flag(40),
      room2: flag(42),
      mine: flag(41),
    });
    assert.deepEqual(JSON.parse(String(pending["world"])), {
      rooms: { "1": { title: "My home" }, "2": { title: "Hall" } },
      facts: {},
      quests: {},
    });
    // Room 1's title differs on both sides. The creator's stays and the World is named.
    assert.deepEqual(drafts.status().overlapping, ["world"]);
    compiles(saved, drafts.changes());
    assert.equal(row(projectId, "bindings")?.content, releasedBindings, "opening writes nothing");
    // LOGIC 1 can be edited together with Game state straight away.
    drafts.stageTransaction([
      { key: "logic:1", content: "set(mine); return;" },
      { key: "bindings", content: String(pending["bindings"]) },
    ]);
    compiles(saved, drafts.changes());
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a document that cannot be merged keeps the edit and leaves every part editable", async () => {
  const projectId = "parts-documents-damaged";
  const saved = game({ "logic:1": "original", bindings: JSON.stringify({ door_open: flag(40) }) });
  storeReleasedRows(projectId, saved.image(), { bindings: "{ not json", tests: "{ not json" });
  saved.change("bindings", JSON.stringify({ door_open: flag(40), room2: flag(42) }));
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    assert.equal(drafts.isBlocked(), false);
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(contents(drafts.changes()), {
      bindings: "{ not json",
      tests: "{ not json",
    });
    // The game has no Tests, so nothing of the game's is at stake there.
    assert.deepEqual(drafts.status().overlapping, ["bindings"]);
    drafts.stageTransaction([
      { key: "logic:1", content: "typed" },
      { key: "bindings", content: JSON.stringify({ door_open: flag(40), room2: flag(42) }) },
    ]);
    assert.equal(contents(drafts.changes())["logic:1"], "typed");
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

// The choice: while a part waits the creator picks one version. Either way the game's change
// stays in the game, and Undo and Redo move between the two versions only.
async function waitingLogic(projectId: string, storage: ReturnType<typeof journal>) {
  const saved = game({ "logic:1": "original", notes: "plan", bindings: "{}" });
  // This choice and its Undo steps are all on one version.
  const drafts = open(projectId, storage, { ...saved, place: initialPlace });
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "new plan" }]);
  drafts.stage([{ key: "logic:1", content: "my first edit" }]);
  drafts.endTyping();
  drafts.stageTransaction([
    { key: "logic:1", content: "my edit" },
    { key: "bindings", content: '{"mine":{"kind":"flag","num":41}}' },
  ]);
  changeLive(drafts, saved, { "logic:1": "the game's edit" });
  assert.deepEqual(drafts.waiting(), [{ key: "logic:1", content: "my edit" }]);
  return { saved, drafts };
}

test("Keep my edit makes the edit an ordinary one on the game's part, and Undo stops at the game's text", async () => {
  const projectId = "parts-choose-edit";
  const storage = journal();
  const { saved, drafts } = await waitingLogic(projectId, storage);
  try {
    assert.deepEqual(drafts.editedWith("logic:1"), ["bindings"]);
    drafts.choose("logic:1", "edit");
    assert.deepEqual(drafts.waiting(), []);
    assert.equal(contents(drafts.changes())["logic:1"], "my edit");
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("the game's edit"));

    assert.equal(drafts.undo(), true);
    assert.equal(contents(drafts.changes())["logic:1"], "the game's edit");
    // Older steps no longer reach LOGIC 1: they undo the other parts and leave the game's text.
    while (drafts.status().canUndo) drafts.undo();
    assert.deepEqual(contents(drafts.changes()), {
      "logic:1": "the game's edit",
      bindings: "{}",
      notes: "plan",
    });
    while (drafts.status().canRedo) drafts.redo();
    assert.deepEqual(contents(drafts.changes()), {
      "logic:1": "my edit",
      bindings: '{"mine":{"kind":"flag","num":41}}',
      notes: "new plan",
    });
    await drafts.flush();
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), []);
    assert.equal(contents(reopened.changes())["logic:1"], "my edit");
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("Use the game's version is an edit of its own, so Undo brings the creator's version back", async () => {
  const projectId = "parts-choose-game";
  const storage = journal();
  const { saved, drafts } = await waitingLogic(projectId, storage);
  try {
    drafts.choose("logic:1", "game");
    assert.deepEqual(drafts.waiting(), []);
    assert.equal(contents(drafts.changes())["logic:1"], "the game's edit");
    assert.equal(contents(drafts.changes())["notes"], "new plan", "other edits are untouched");

    assert.equal(drafts.undo(), true);
    assert.deepEqual(drafts.waiting(), []);
    assert.equal(contents(drafts.changes())["logic:1"], "my edit");
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf("the game's edit"));
    assert.equal(drafts.redo(), true);
    assert.equal(contents(drafts.changes())["logic:1"], "the game's edit");
    // My version is an unsaved edit again, so Undo takes it back before any older version.
    while (drafts.status().canUndo) drafts.undo();
    assert.equal(contents(drafts.changes())["logic:1"], "the game's edit");
    assert.equal(drafts.redo(), true);
    assert.equal(contents(drafts.changes())["logic:1"], "my edit");
    await drafts.flush();
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), []);
    assert.equal(contents(reopened.changes())["logic:1"], "my edit");
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("a choice works for a part one side deleted", async () => {
  const projectId = "parts-choose-deleted";
  const saved = game({ "logic:3": "room three", "logic:4": "room four" });
  const drafts = open(projectId, journal(), saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:3", content: "my room three" }]);
    drafts.stageTransaction([{ key: "logic:4", content: null }]);
    // The game deletes LOGIC 3 and changes LOGIC 4.
    changeLive(drafts, saved, { "logic:3": undefined, "logic:4": "room four, changed" });
    assert.deepEqual(contents(drafts.waiting()), { "logic:3": "my room three", "logic:4": null });
    drafts.choose("logic:3", "game");
    assert.equal(contents(drafts.changes())["logic:3"], null, "the part stays deleted");
    drafts.undo();
    assert.equal(contents(drafts.changes())["logic:3"], "my room three");
    drafts.choose("logic:4", "edit");
    assert.equal(contents(drafts.changes())["logic:4"], null, "the creator's deletion stands");
    drafts.undo();
    assert.equal(contents(drafts.changes())["logic:4"], "room four, changed");
    assert.deepEqual(drafts.waiting(), []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a change that reaches a waiting part is refused whole and says which part to choose", async () => {
  const { drafts } = await waitingLogic("parts-choose-refused", journal());
  try {
    assert.throws(
      () =>
        drafts.stageTransaction([
          { key: "notes", content: "with the room" },
          { key: "logic:1", content: "typed over it" },
        ]),
      /Choose which LOGIC 1 to keep first\. This change was not made\./,
    );
    assert.equal(contents(drafts.changes())["notes"], "new plan");
    assert.deepEqual(drafts.waiting(), [{ key: "logic:1", content: "my edit" }]);
    assert.equal(drafts.status().conflict, false);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

// The screen pauses editing on the store's typed answer, never on the wording of an error.
test("a save another page refused is told apart from one that storage refused", async (t) => {
  const projectId = "parts-typed-conflict";
  const saved = game({ notes: "plan" });
  const first = open(projectId, journal(), saved);
  const second = open(projectId, journal(), saved);
  try {
    await first.ready;
    await second.ready;
    assert.equal(second.status().conflict, false);
    first.stage([{ key: "notes", content: "first page" }]);
    await first.flush();
    second.stage([{ key: "notes", content: "second page" }]);
    await assert.rejects(second.flush());
    assert.equal(second.status().conflict, true);
    assert.notEqual(second.status().error, "");

    const set = records.set.bind(records);
    const write = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (String(key).endsWith("/notes")) throw new Error("Storage refused the write");
      return set(key, value);
    });
    first.stage([{ key: "notes", content: "first page again" }]);
    await assert.rejects(first.flush(), /Storage refused the write/);
    assert.equal(first.status().conflict, false);
    assert.match(first.status().error, /Storage refused the write/);
    write.mock.restore();
    await first.flush();
    assert.equal(first.status().error, "");
    await first.clear();
  } finally {
    first.dispose();
    second.dispose();
  }
});

for (const version of ["edit", "game"] as const)
  test(`a choice of ${version === "edit" ? "my edit" : "the game's version"} survives closing before it is saved, and a refused save`, async (t) => {
    const projectId = `parts-choose-close-${version}`;
    const storage = journal();
    const { saved, drafts } = await waitingLogic(projectId, storage);
    const chosen = version === "edit" ? "my edit" : "the game's edit";
    try {
      const set = records.set.bind(records);
      const write = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
        if (String(key).endsWith("/logic:1")) throw new Error("Storage refused the write");
        return set(key, value);
      });
      drafts.choose("logic:1", version);
      await assert.rejects(drafts.flush(), /Storage refused the write/);
      write.mock.restore();
      assert.equal(drafts.status().conflict, false);
      assert.deepEqual(drafts.waiting(), []);
      assert.equal(contents(drafts.changes())["logic:1"], chosen);
    } finally {
      // The page closes with the choice only in its recovery copy.
      drafts.dispose();
    }
    const reopened = open(projectId, storage, saved);
    try {
      await reopened.ready;
      assert.deepEqual(reopened.waiting(), [], "the choice is not asked again");
      assert.equal(
        contents(reopened.changes())["logic:1"] ?? saved.read("logic:1"),
        chosen,
        "the chosen version is the part's text",
      );
      assert.equal(contents(reopened.changes())["notes"], "new plan");
      await reopened.flush();
      await reopened.clear();
    } finally {
      reopened.dispose();
    }
  });

// The rule: a Change number that the tab did not finish is finished at the next visit, whatever
// happened to the game in between. If the game was saved again since, a new room for example,
// no page can stand on the move's own game any more, so each edit lands on its own part. The
// project is never locked and every edit is kept.
function interruptedNumberChange(projectId: string) {
  const storage = journal();
  const saved = game({ "logic:1": "room one", notes: "plan" });
  const operation = {
    from: "logic:1",
    to: "logic:2",
    commit: "move",
    before: saved.image(),
    after: "game-1",
  };
  const commit = (id: string, parent: string | null, changed: string[]) => ({
    id,
    parent,
    label: id,
    origin: "logic" as const,
    author: "creator" as const,
    time: 0,
    documents: {},
    changed,
  });
  const moved = commit(operation.commit, null, [operation.from, operation.to]);
  const input = {
    place: saved.place,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
  };
  return {
    saved,
    operation,
    input,
    /** The tab applies the edits, saves the move, and closes before its cleanup. */
    async interrupt(typedDuringSave?: string) {
      const drafts = openProjectDrafts(input);
      await drafts.ready;
      drafts.stage([{ key: "logic:1", content: "room one, edited" }]);
      drafts.stage([{ key: "notes", content: "new plan" }]);
      const version = drafts.editVersion();
      await drafts.prepareRenumber(operation, version);
      changeLive(
        drafts,
        saved,
        { "logic:1": undefined, "logic:2": "room one, edited", notes: "new plan" },
        ["logic:1", "logic:2", "notes"],
      );
      assert.equal(saved.image(), operation.after);
      if (typedDuringSave !== undefined) {
        drafts.stage([{ key: operation.from, content: typedDuringSave }]);
        drafts.stage([{ key: "notes", content: "newer plan" }]);
      }
      await drafts.flush();
      drafts.dispose();
    },
    history: (roomBuilt: boolean) => ({
      cursor: roomBuilt ? "room" : operation.commit,
      commits: roomBuilt ? [moved, commit("room", operation.commit, ["logic:3"])] : [moved],
    }),
    /** Saved History as a page opened before the number change holds it. */
    historyBefore: () => ({ cursor: "start", commits: [commit("start", null, ["notes"])] }),
  };
}

for (const typed of [false, true])
  test(`a number change interrupted before a new room was built is finished without a lock (${typed ? "typing during the save" : "no later typing"})`, async () => {
    const setup = interruptedNumberChange(`parts-renumber-moved-on-${typed}`);
    await setup.interrupt(typed ? "typed during the save" : undefined);
    // The game is saved again before the creator returns to Create.
    setup.saved.change("logic:3", "generated room");
    const reopened = openProjectDrafts({ ...setup.input, savedHistory: setup.history(true) });
    try {
      await reopened.ready;
      assert.equal(reopened.status().error, "");
      assert.equal(reopened.status().conflict, false);
      assert.equal(reopened.isBlocked(), false);
      // Applied edits leave nothing behind. Later typing is kept: Notes as an ordinary edit, and
      // the moved LOGIC at its new number, where the creator chooses between it and the game's.
      assert.deepEqual(contents(reopened.changes()), typed ? { notes: "newer plan" } : {});
      assert.deepEqual(
        contents(reopened.waiting()),
        typed ? { "logic:2": "typed during the save" } : {},
      );
      assert.deepEqual(reopened.status().unknown, typed ? ["logic:2"] : []);
      await reopened.flush();
      assert.equal(reopened.status().error, "");
      assert.equal(
        row(setup.input.projectId, "logic:1"),
        undefined,
        "nothing is left at the old number",
      );
      // The creator goes on editing and saving.
      reopened.stage([{ key: "notes", content: "after the visit" }]);
      await reopened.flush();
      assert.equal(contents(reopened.changes())["notes"], "after the visit");
    } finally {
      reopened.dispose();
    }
    // The next visit finds the same edits and no move left to finish.
    const again = openProjectDrafts({ ...setup.input, savedHistory: setup.history(true) });
    try {
      await again.ready;
      assert.equal(again.status().error, "");
      assert.equal(again.isBlocked(), false);
      assert.deepEqual(contents(again.changes()), { notes: "after the visit" });
      assert.deepEqual(
        contents(again.waiting()),
        typed ? { "logic:2": "typed during the save" } : {},
      );
      await again.clear();
    } finally {
      again.dispose();
    }
  });

test("a page on another game leaves an interrupted number change for the matching game", async () => {
  const setup = interruptedNumberChange("parts-renumber-stale-page");
  await setup.interrupt("typed during the save");
  // No save since the move: a page whose game is not the moved one is behind, and must wait.
  const stale = openProjectDrafts({
    ...setup.input,
    currentImage: () => "another-game",
    savedHistory: setup.history(false),
  });
  await stale.ready;
  assert.equal(stale.status().conflict, true);
  await assert.rejects(stale.flush(), /another tab/);
  stale.dispose();
  const matching = openProjectDrafts({ ...setup.input, savedHistory: setup.history(false) });
  try {
    await matching.ready;
    assert.equal(matching.status().error, "");
    assert.deepEqual(contents(matching.changes()), {
      "logic:2": "typed during the save",
      notes: "newer plan",
    });
    await matching.clear();
  } finally {
    matching.dispose();
  }
});

test("a page opened before a number change leaves the interrupted change for the matching game", async () => {
  const setup = interruptedNumberChange("parts-renumber-earlier-page");
  const before = setup.saved.copy();
  await setup.interrupt("typed during the save");
  setup.saved.change("logic:3", "generated room");
  const stored = () =>
    ["logic:1", "logic:2", "notes"].map((key) => {
      const edit = row(setup.input.projectId, key);
      return edit && [key, edit.content, edit.renumber?.commit, edit.renumber?.applied];
    });
  const left = stored();
  assert.deepEqual(left, [
    ["logic:1", "typed during the save", "move", false],
    undefined,
    ["notes", "newer plan", "move", false],
  ]);
  // This page still holds the game and the History from before the change. Its History has
  // not reached the change, so the change is not this page's to finish.
  const earlier = openProjectDrafts({
    ...setup.input,
    currentImage: before.image,
    read: before.read,
    savedHistory: setup.historyBefore(),
  });
  await earlier.ready;
  await earlier.flush().catch(() => undefined);
  earlier.dispose();
  assert.deepEqual(stored(), left, "the stored edits are as the interrupted change left them");
  const matching = openProjectDrafts({ ...setup.input, savedHistory: setup.history(true) });
  try {
    await matching.ready;
    assert.equal(matching.status().error, "");
    assert.deepEqual(contents(matching.changes()), { notes: "newer plan" });
    assert.deepEqual(contents(matching.waiting()), { "logic:2": "typed during the save" });
    await matching.clear();
  } finally {
    matching.dispose();
  }
});

// Combining text. When the game and an unsaved edit changed different lines of one text, and the
// text both started from is at hand, the edit becomes the text with both changes. The creator
// is told, and can set the two apart again. No Undo step brings back a text without the game's
// change. Lines that touch, and a combined text that stops compiling, make the part wait.
const lines = (...rows: string[]) => rows.map((row) => `${row}\n`).join("");
const roomBase = lines("one", "two", "three", "four", "five", "six");
const roomAgent = lines("AGENT", "two", "three", "four", "five", "six");
async function combinedLogic(
  projectId: string,
  storage: ReturnType<typeof journal>,
  compiles?: Parameters<typeof openProjectDrafts>[0]["compiles"],
) {
  const saved = game({ "logic:1": roomBase, notes: "plan\n" });
  const drafts = openProjectDrafts({
    place: saved.place,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
    ...(compiles && { compiles }),
  });
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: lines("one", "two", "three", "four", "five", "MINE") }]);
  drafts.endTyping();
  drafts.stage([
    { key: "logic:1", content: lines("one", "two", "three", "four", "five", "MINE", "more") },
  ]);
  drafts.endTyping();
  // Both edits were typed while the Agent's change was on its way.
  changeLive(drafts, saved, { "logic:1": roomAgent }, undefined, 0);
  return { saved, drafts };
}
const both = lines("AGENT", "two", "three", "four", "five", "MINE", "more");

test("an edit elsewhere in the same LOGIC is combined with the game's change, and says so", async () => {
  const projectId = "parts-combine";
  const storage = journal();
  const { saved, drafts } = await combinedLogic(projectId, storage);
  try {
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(contents(drafts.changes()), { "logic:1": both });
    assert.deepEqual(drafts.status().combined, ["logic:1"]);
    await drafts.flush();
    assert.equal(row(projectId, "logic:1")?.basePart, partBaseOf(roomAgent));
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), []);
    assert.deepEqual(contents(reopened.changes()), { "logic:1": both });
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("no Undo step of a combined text brings back a text without the game's change", async () => {
  const { drafts } = await combinedLogic("parts-combine-undo", journal());
  try {
    const seen: string[] = [];
    while (drafts.status().canUndo) {
      drafts.undo();
      seen.push(String(contents(drafts.changes())["logic:1"] ?? roomAgent));
    }
    assert.deepEqual(seen, [lines("AGENT", "two", "three", "four", "five", "MINE"), roomAgent]);
    while (drafts.status().canRedo) drafts.redo();
    assert.equal(contents(drafts.changes())["logic:1"], both);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("Undo still takes one step at a time after the game got a VIEW that a step changed with its LOGIC", async () => {
  const [drawn, redrawn] = [new Uint8Array([1]), new Uint8Array([2])];
  const saved = game({ "logic:1": "return;", "view:1": drawn });
  const drafts = open("parts-step-of-two", journal(), saved);
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "set(f40);\nreturn;" }]);
    drafts.stage([
      { key: "view:1", content: redrawn },
      { key: "logic:1", content: "set(f40);\nanimate.obj(o1);\nreturn;" },
    ]);
    // An AI change brings the same VIEW and nothing else.
    changeLive(drafts, saved, { "view:1": redrawn });
    drafts.undo();
    assert.equal(contents(drafts.changes())["logic:1"], "set(f40);\nreturn;");
    drafts.undo();
    assert.equal(contents(drafts.changes())["logic:1"] ?? saved.read("logic:1"), "return;");
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a combined text can be set apart: the creator's own text waits beside the game's", async () => {
  const projectId = "parts-combine-apart";
  const storage = journal();
  const { saved, drafts } = await combinedLogic(projectId, storage);
  const mine = lines("one", "two", "three", "four", "five", "MINE", "more");
  try {
    drafts.separate("logic:1");
    assert.deepEqual(drafts.status().combined, []);
    assert.deepEqual(contents(drafts.changes()), {});
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    assert.deepEqual(drafts.status().unknown, [], "the game is known to have changed the part");
    assert.equal(saved.read("logic:1"), roomAgent, "the game keeps its change");
    await drafts.flush();
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(contents(reopened.waiting()), { "logic:1": mine });
    reopened.choose("logic:1", "edit");
    assert.deepEqual(contents(reopened.changes()), { "logic:1": mine });
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("typing on in a combined text accepts it", async () => {
  const { drafts } = await combinedLogic("parts-combine-typing", journal());
  try {
    drafts.stage([{ key: "logic:1", content: `${both}typed on\n` }]);
    assert.deepEqual(drafts.status().combined, []);
    drafts.separate("logic:1");
    assert.deepEqual(drafts.waiting(), []);
    assert.equal(contents(drafts.changes())["logic:1"], `${both}typed on\n`);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("edits to lines that touch are not combined: the part waits", async () => {
  const saved = game({ "logic:1": roomBase });
  const drafts = open("parts-combine-clash", journal(), saved);
  try {
    await drafts.ready;
    const mine = lines("one", "MINE", "three", "four", "five", "six");
    drafts.stage([{ key: "logic:1", content: mine }]);
    changeLive(drafts, saved, { "logic:1": roomAgent });
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    assert.deepEqual(drafts.status().combined, []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a combined text that stops compiling is not kept: the part waits", async () => {
  // Compiles unless it holds both AGENT and MINE, as when each side declares the same name.
  const asked: string[] = [];
  const { drafts } = await combinedLogic("parts-combine-compile", journal(), (key, source) => {
    asked.push(key);
    return !(source.includes("AGENT") && source.includes("MINE"));
  });
  try {
    assert.deepEqual(contents(drafts.waiting()), {
      "logic:1": lines("one", "two", "three", "four", "five", "MINE", "more"),
    });
    assert.deepEqual(drafts.status().combined, []);
    assert.deepEqual(asked, ["logic:1", "logic:1"]);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a text that did not compile before is still combined, and Notes is never compiled", async () => {
  const asked: string[] = [];
  const { saved, drafts } = await combinedLogic("parts-combine-broken", journal(), (key) => {
    asked.push(key);
    return false;
  });
  try {
    assert.deepEqual(contents(drafts.changes()), { "logic:1": both });
    drafts.stage([{ key: "notes", content: "plan\nmine\n" }]);
    changeLive(drafts, saved, { notes: "agent\nplan\n" });
    assert.equal(contents(drafts.changes())["notes"], "agent\nplan\nmine\n");
    assert.deepEqual(drafts.status().combined.toSorted(), ["logic:1", "notes"]);
    assert.deepEqual(asked, ["logic:1"], "the compiler was asked once, about the creator's LOGIC");
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a name the combined text uses may come from another unsaved edit", async () => {
  const saved = game({ "logic:1": roomBase, bindings: "{}" });
  const seen: (string | undefined)[] = [];
  const drafts = openProjectDrafts({
    place: saved.place,
    projectId: "parts-combine-names",
    lifetime: "initial",
    journal: journal(),
    currentImage: saved.image,
    read: saved.read,
    compiles(_key, _source, read) {
      seen.push(read("bindings") as string | undefined);
      return true;
    },
  });
  try {
    await drafts.ready;
    drafts.stage([{ key: "bindings", content: '{"mine":{"kind":"flag","num":41}}' }]);
    drafts.stage([{ key: "logic:1", content: `${roomBase}set(mine);\n` }]);
    changeLive(drafts, saved, { "logic:1": roomAgent });
    assert.equal(contents(drafts.changes())["logic:1"], `${roomAgent}set(mine);\n`);
    assert.deepEqual(seen, [
      '{"mine":{"kind":"flag","num":41}}',
      '{"mine":{"kind":"flag","num":41}}',
    ]);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a combined text survives a refused save and a tab closed before it is saved", async (t) => {
  const projectId = "parts-combine-close";
  const storage = journal();
  const { saved, drafts } = await combinedLogic(projectId, storage);
  try {
    const set = records.set.bind(records);
    const write = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (String(key).endsWith("/logic:1")) throw new Error("Storage refused the write");
      return set(key, value);
    });
    await assert.rejects(drafts.flush(), /Storage refused the write/);
    write.mock.restore();
    assert.deepEqual(contents(drafts.changes()), { "logic:1": both });
    assert.equal(drafts.status().conflict, false);
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, saved);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.waiting(), [], "the combined text is an ordinary edit");
    assert.deepEqual(contents(reopened.changes()), { "logic:1": both });
    await reopened.flush();
    await reopened.clear();
  } finally {
    reopened.dispose();
  }
});

test("picture source is combined like LOGIC, and other parts are never combined", async () => {
  const saved = game({ "picture:1": roomBase, words: roomBase });
  const drafts = open("parts-combine-kinds", journal(), saved);
  try {
    await drafts.ready;
    const mine = lines("one", "two", "three", "four", "five", "MINE");
    drafts.stage([{ key: "picture:1", content: mine }]);
    drafts.stage([{ key: "words", content: mine }]);
    changeLive(drafts, saved, { "picture:1": roomAgent, words: roomAgent });
    assert.deepEqual(contents(drafts.changes()), {
      "picture:1": lines("AGENT", "two", "three", "four", "five", "MINE"),
    });
    assert.deepEqual(contents(drafts.waiting()), { words: mine });
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("the compile check reads one LOGIC among the names it is given", () => {
  const names = (key: string) =>
    key === "bindings" ? '{"door_open":{"kind":"flag","num":41}}' : undefined;
  const none = () => undefined;
  const source = "if (isset(door_open)) {\n  reset(door_open);\n}\nreturn;\n";
  assert.equal(partSourceCompiles("logic:1", source, names, "2.936"), true);
  assert.equal(partSourceCompiles("logic:1", source, none, "2.936"), false, "an unknown name");
  // Each side adding the same name is the clash a line merge cannot see.
  const twice = `#define lamp 60\n#define lamp 61\n${source}`;
  assert.equal(partSourceCompiles("logic:1", twice, names, "2.936"), false);
  assert.equal(partSourceCompiles("logic:1", `#define lamp 60\n${source}`, names, "2.936"), true);
});

test("the notice says which edits were combined with the game's change", () => {
  assert.equal(
    keptEditsNotice([], [], [], ["logic:1"]),
    "Your edit to LOGIC 1 was combined with the game's change.",
  );
  assert.equal(
    keptEditsNotice(["logic:2"], [], [], ["logic:1", "notes"]),
    "LOGIC 2 changed in the game after your unsaved edit. Choose the version to keep. Your edits to LOGIC 1 and Notes were combined with the game's changes.",
  );
});

// Before the Agent's change is applied, the store says which unsaved edits it would clash with,
// so Apply can ask first. Asking changes nothing.
test("the store names the unsaved edits a change would clash with, and changes nothing", async () => {
  const saved = game({ "logic:1": roomBase, "logic:2": roomBase, words: "[]", notes: "plan\n" });
  const drafts = openProjectDrafts({
    place: saved.place,
    projectId: "parts-clashes",
    lifetime: "initial",
    journal: journal(),
    currentImage: saved.image,
    read: saved.read,
    compiles: (_key, source) => !source.includes("BROKEN"),
  });
  try {
    await drafts.ready;
    const mine = lines("one", "two", "three", "four", "five", "MINE");
    drafts.stage([{ key: "logic:1", content: mine }]);
    drafts.stage([{ key: "words", content: '[["look",1]]' }]);
    const before = structuredClone(drafts.changes());
    const clash = (changes: Record<string, string | null>) =>
      drafts.clashes(Object.entries(changes).map(([key, content]) => ({ key, content })));
    assert.deepEqual(clash({ "logic:2": roomAgent, notes: "new plan\n" }), [], "other parts");
    assert.deepEqual(clash({ "logic:1": roomAgent }), [], "other lines of the same LOGIC");
    assert.deepEqual(clash({ "logic:1": mine }), [], "the same text");
    assert.deepEqual(
      clash({ "logic:1": lines("one", "two", "three", "four", "five", "AGENT") }),
      ["logic:1"],
      "the same line",
    );
    assert.deepEqual(clash({ "logic:1": null }), ["logic:1"], "a deletion");
    assert.deepEqual(
      clash({ "logic:1": lines("BROKEN", "two", "three", "four", "five", "six") }),
      ["logic:1"],
      "a combined text that stops compiling",
    );
    assert.deepEqual(clash({ words: '[["get",2]]' }), ["words"], "a part that is never combined");
    assert.deepEqual(clash({ "logic:1": roomAgent, words: "[]" }), [], "the game's own text");
    assert.deepEqual(drafts.changes(), before);
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(drafts.status().combined, []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a change to a part whose choice between two versions still waits is a clash, wherever it falls", async () => {
  const saved = game({ "logic:1": roomBase, "logic:2": roomBase });
  const drafts = open("parts-clash-waiting", journal(), saved);
  try {
    await drafts.ready;
    const mine = lines("one", "two", "three", "four", "five", "MINE");
    const first = lines("one", "two", "three", "four", "five", "AGENT");
    drafts.stage([{ key: "logic:1", content: mine }]);
    changeLive(drafts, saved, { "logic:1": first });
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    const clash = (content: string) => drafts.clashes([{ key: "logic:1", content }]);
    const again = lines("one", "two", "three", "four", "five", "AGAIN");
    assert.deepEqual(clash(again), ["logic:1"], "the same line");
    const elsewhere = lines("AGAIN", "two", "three", "four", "five", "AGENT");
    assert.deepEqual(clash(elsewhere), ["logic:1"], "another line");
    assert.deepEqual(clash(first), [], "the game's own text");
    assert.deepEqual(clash(mine), [], "the creator's own text");
    assert.deepEqual(drafts.clashes([{ key: "logic:2", content: again }]), [], "another part");
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    drafts.choose("logic:1", "game");
    assert.deepEqual(clash(again), [], "after the choice");
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("typing undone before the game changed stays undone: a new change ends Redo", async () => {
  const saved = game({ "logic:1": roomBase, words: "[]" });
  const drafts = open("parts-carry-steps", journal(), saved);
  try {
    await drafts.ready;
    const mine = lines("one", "two", "three", "four", "five", "MINE");
    drafts.stage([{ key: "logic:1", content: mine }]);
    drafts.undo();
    assert.equal(drafts.status().canRedo, true);
    changeLive(drafts, saved, { "logic:1": roomAgent });
    assert.equal(drafts.status().canRedo, false);
    assert.equal(drafts.redo(), false);
    assert.deepEqual(drafts.changes(), []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("a text combined with a second change still goes back to the creator's own first text", async () => {
  const { saved, drafts } = await combinedLogic("parts-combine-again", journal());
  const mine = lines("one", "two", "three", "four", "five", "MINE", "more");
  try {
    changeLive(drafts, saved, { "logic:1": lines("AGENT", "two", "TWICE", "four", "five", "six") });
    assert.deepEqual(drafts.status().combined, ["logic:1"]);
    assert.equal(
      contents(drafts.changes())["logic:1"],
      lines("AGENT", "two", "TWICE", "four", "five", "MINE", "more"),
    );
    drafts.separate("logic:1");
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("when the game takes its change back, the edit is the creator's own text again", async () => {
  const { saved, drafts } = await combinedLogic("parts-combine-back", journal());
  const mine = lines("one", "two", "three", "four", "five", "MINE", "more");
  try {
    changeLive(drafts, saved, { "logic:1": roomBase });
    assert.deepEqual(contents(drafts.changes()), { "logic:1": mine });
    assert.deepEqual(drafts.status().combined, [], "nothing is combined any more");
    assert.deepEqual(drafts.waiting(), []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("setting a combination apart over a game that holds the creator's base leaves an ordinary edit", async () => {
  const { saved, drafts } = await combinedLogic("parts-combine-base", journal());
  const mine = lines("one", "two", "three", "four", "five", "MINE", "more");
  try {
    // Another part changes: the game still holds the Agent's LOGIC, and the mark stays.
    changeLive(drafts, saved, { notes: "other\n" });
    assert.deepEqual(drafts.status().combined, ["logic:1"]);
    // The game is read as the text the edit was typed over.
    saved.change("logic:1", roomBase);
    drafts.separate("logic:1");
    assert.deepEqual(drafts.waiting(), []);
    assert.deepEqual(contents(drafts.changes()), { "logic:1": mine });
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("Update of a combined text ends the notice", async () => {
  const { saved, drafts } = await combinedLogic("parts-combine-update", journal());
  try {
    changeLive(drafts, saved, { "logic:1": both }, ["logic:1"]);
    assert.deepEqual(drafts.status().combined, []);
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});

test("an edit whose version is gone from History goes back to the game's text, not to an older one", async () => {
  const storage = journal();
  const saved = game({ "logic:1": "// one\n// two\nreturn;" });
  let version = "first";
  const drafts = openProjectDrafts({
    projectId: "parts-pruned-version",
    lifetime: "initial",
    journal: storage,
    currentImage: saved.image,
    read: saved.read,
    place: () => ({ version, next: undefined }),
  });
  await drafts.ready;
  try {
    drafts.stageTransaction([{ key: "logic:1", content: "// mine\n// two\nreturn;" }]);
    version = "second";
    changeLive(drafts, saved, { "logic:1": "// one\n// two\nreturn; // the Agent's" });
    assert.equal(drafts.next("undo"), "version");
    // History has no version to go back to, so Undo is about the edit after all.
    assert.equal(drafts.undo(undefined, true), true);
    assert.equal(drafts.changes()[0]!.content, "// one\n// two\nreturn; // the Agent's");
    assert.equal(drafts.undo(), false);
    assert.equal(drafts.next("redo"), "edit");
    assert.equal(drafts.redo(), true);
    assert.equal(drafts.changes()[0]!.content, "// mine\n// two\nreturn; // the Agent's");
  } finally {
    drafts.dispose();
  }
});

test("typing that waits, since the joined text would not compile, is not taken by Undo", async () => {
  const saved = game({ "logic:1": roomBase });
  let version = "first";
  const drafts = openProjectDrafts({
    projectId: "parts-late-waits",
    lifetime: "initial",
    journal: journal(),
    currentImage: saved.image,
    read: saved.read,
    place: () => ({ version, next: undefined }),
    compiles: (_key, source) => !(source.includes("AGENT") && source.includes("MINE")),
  });
  try {
    await drafts.ready;
    // Typed while the Agent's change was on its way, so the step was made after the press.
    const mine = lines("one", "two", "three", "four", "five", "MINE");
    drafts.stageTransaction([{ key: "logic:1", content: mine }]);
    const before = saved.capture();
    saved.change("logic:1", roomAgent);
    version = "second";
    drafts.rebase(before, saved.capture(), undefined, 0);
    assert.deepEqual(contents(drafts.waiting()), { "logic:1": mine });
    assert.equal(drafts.next("undo"), "version", "Undo is about the Agent's change");
    await drafts.clear();
  } finally {
    drafts.dispose();
  }
});
