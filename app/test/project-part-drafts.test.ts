import assert from "node:assert/strict";
import { initialPlace } from "./storageFixture.ts";
import type { ProjectHistoryState } from "../../src/authoring/projectHistoryData.ts";
import { test, type TestContext } from "node:test";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { capturePartDraftRecovery, openProjectDrafts } from "../src/project/projectPartDrafts.ts";
import {
  readPartDraftKeys,
  readPartDraftRetirements,
} from "../src/project/projectPartDraftRecords.ts";
/** A game with none of the parts these edits touch. */
const noParts = (): undefined => undefined;
/** The game on one side of a change, holding a World and no other part. */
const gameStep = (documentId: string, world: string | undefined) => ({
  documentId,
  world,
  read: (key: string) => (key === "world" ? world : undefined),
});

const records = installIndexedDbFixture();

for (const refuseWrite of [false, true])
  test(`rebased room drafts recover after closing ${refuseWrite ? "after a refused write" : "before the write commits"}`, async () => {
    const projectId = `draft-room-rebase-${refuseWrite}`;
    const storage = journal();
    let image = "before-room";
    const world = { rooms: { "1": { title: "Home" } } };
    const next = { rooms: { "1": { title: "Home" }, "2": { title: "Hall" } } };
    const read = (key: string) =>
      key === "world" ? JSON.stringify(image === "before-room" ? world : next) : undefined;
    const drafts = openProjectDrafts({
      place: initialPlace,
      read,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
    });
    await drafts.ready;
    drafts.stage([
      { key: "notes", content: "keep my draft" },
      { key: "world", content: JSON.stringify({ rooms: { "1": { title: "Garden" } } }) },
    ]);
    await drafts.flush();
    image = "after-room";
    drafts.rebase(
      gameStep("before-room", JSON.stringify(world)),
      gameStep(image, JSON.stringify(next)),
    );
    const set = records.set.bind(records);
    if (refuseWrite) {
      records.set = (key, value) => {
        if (key === `part-drafts/${projectId}/notes`) throw new Error("room draft write refused");
        return set(key, value);
      };
      try {
        await assert.rejects(drafts.flush(), /room draft write refused/);
      } finally {
        records.set = set;
      }
    }
    drafts.dispose();
    const recovered = openProjectDrafts({
      place: initialPlace,
      read,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
    });
    try {
      await recovered.ready;
      assert.equal(recovered.status().error, "");
      assert.equal(
        recovered.changes().find((change) => change.key === "notes")!.content,
        "keep my draft",
      );
      assert.deepEqual(
        JSON.parse(String(recovered.changes().find((change) => change.key === "world")!.content)),
        { rooms: { "1": { title: "Garden" }, "2": { title: "Hall" } } },
      );
      await recovered.flush();
      // A page still showing the game from before the room reads the same edits.
      const olderPage = openProjectDrafts({
        place: initialPlace,
        read: (key) => (key === "world" ? JSON.stringify(world) : undefined),
        projectId,
        lifetime: "initial",
        journal: journal(),
        currentImage: () => "before-room",
      });
      try {
        await olderPage.ready;
        olderPage.rebase(
          gameStep("before-room", JSON.stringify(world)),
          gameStep(image, JSON.stringify(next)),
        );
        // An older page is no longer read-only: it keeps the edits and keeps saving.
        await olderPage.flush();
        assert.equal(olderPage.status().error, "");
        assert.equal(
          olderPage.changes().find((change) => change.key === "notes")!.content,
          "keep my draft",
        );
        assert.deepEqual(
          JSON.parse(String(olderPage.changes().find(({ key }) => key === "world")!.content)),
          { rooms: { "1": { title: "Garden" }, "2": { title: "Hall" } } },
        );
        // The older page wrote last, so the cleanup is its to make.
        await olderPage.clear();
      } finally {
        olderPage.dispose();
      }
    } finally {
      recovered.dispose();
    }
  });

test("ordinary edits undo newest first, group typing, and clear Redo after a fresh edit", async () => {
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: "ordinary-undo",
    lifetime: "initial",
    journal: journal(),
    read: (key) => (key === "notes" ? "committed note" : key === "world" ? "old name" : "end\n"),
  });
  await drafts.ready;
  drafts.stageTransaction([{ key: "world", content: "new name" }]);
  assert.equal(drafts.status().canUndo, true);
  drafts.stageTransaction([{ key: "picture:2", content: "vis 4\nend\n" }]);
  drafts.stageTransaction([{ key: "picture:2", content: "vis 4\nfill 0,0\nend\n" }]);
  assert.equal(drafts.undo(), true);
  assert.equal(drafts.changes().find(({ key }) => key === "picture:2")?.content, "vis 4\nend\n");
  assert.equal(drafts.undo(), true);
  assert.equal(drafts.changes().find(({ key }) => key === "picture:2")?.content, "end\n");
  assert.equal(drafts.undo(), true);
  assert.equal(drafts.changes().find(({ key }) => key === "world")?.content, "old name");
  drafts.stage([{ key: "notes", content: "a" }]);
  drafts.stage([{ key: "notes", content: "ab" }]);
  drafts.undo();
  assert.equal(drafts.changes().find(({ key }) => key === "notes")?.content, "committed note");
  drafts.stage([{ key: "notes", content: "fresh" }]);
  assert.equal(drafts.redo(), false);
  await drafts.flush();
  await drafts.clear();
  drafts.dispose();
});

test("uninterrupted typing stays one Undo across slow saves and clock changes", async (t) => {
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: "slow-typing-undo",
    lifetime: "initial",
    journal: journal(),
    read: () => "original",
  });
  let time = 0;
  t.mock.method(Date, "now", () => time);
  t.mock.method(performance, "now", () => 0);
  await drafts.ready;
  try {
    drafts.stage([{ key: "logic:1", content: "p" }]);
    await drafts.flush();
    time = 5_000;
    drafts.stage([{ key: "logic:1", content: "print" }]);
    await drafts.flush();
    time = -5_000;
    drafts.stage([{ key: "logic:1", content: 'print("hello");' }]);
    drafts.undo();
    assert.equal(drafts.changes()[0]?.content, "original");
    assert.equal(drafts.status().canUndo, false);
    drafts.redo();
    assert.equal(drafts.changes()[0]?.content, 'print("hello");');
  } finally {
    drafts.dispose();
  }
});

for (const key of ["logic:1", "notes", "words"])
  test(`a pause, another line or a paste starts a new Undo step in ${key}`, async (t) => {
    const drafts = openProjectDrafts({
      place: initialPlace,
      projectId: `typing-steps-${key}`,
      lifetime: "initial",
      journal: journal(),
      read: () => "one\ntwo\n",
    });
    let time = 0;
    t.mock.method(performance, "now", () => time);
    await drafts.ready;
    const type = (after: number, content: string) => {
      time += after;
      drafts.stage([{ key, content }]);
    };
    try {
      type(0, "one m\ntwo\n");
      type(900, "one mo\ntwo\n");
      // Slow typing goes on as long as no single pause ends it.
      type(900, "one moon\ntwo\n");
      type(100, "one moon\ntwo s\n");
      type(100, "one moon\ntwo stars\n");
      type(1_000, "one moon\ntwo stars!\n");
      drafts.stageTransaction([{ key, content: "one moon\ntwo stars! and a paste\n" }]);
      type(100, "one moon\ntwo stars! and a paste.\n");
      // Enter goes with the line it starts, also below an empty last line.
      type(100, "one moon\ntwo stars! and a paste.\n\n");
      type(100, "one moon\ntwo stars! and a paste.\n\na sky");
      const steps = [
        "one\ntwo\n",
        "one moon\ntwo\n",
        "one moon\ntwo stars\n",
        "one moon\ntwo stars!\n",
        "one moon\ntwo stars! and a paste\n",
        "one moon\ntwo stars! and a paste.\n",
        "one moon\ntwo stars! and a paste.\n\na sky",
      ];
      for (const content of steps.slice(0, -1).reverse()) {
        assert.equal(drafts.undo(), true);
        assert.equal(drafts.changes()[0]?.content, content);
      }
      assert.equal(drafts.status().canUndo, false);
      for (const content of steps.slice(1)) {
        assert.equal(drafts.redo(), true);
        assert.equal(drafts.changes()[0]?.content, content);
      }
      // Typing right after a Redo is a step of its own too.
      type(10, "one moon\ntwo stars! and a paste.\n\na sky.");
      drafts.undo();
      assert.equal(drafts.changes()[0]?.content, steps.at(-1));
    } finally {
      drafts.dispose();
    }
  });

test("a coordinated draft edit undoes and redoes as one transaction", async () => {
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: "draft-transaction",
    lifetime: "initial",
    journal: journal(),
    read: (key) => (key === "logic:1" ? "set(f36);" : "{}"),
  });
  await drafts.ready;
  drafts.stageTransaction([
    { key: "logic:1", content: "set(gate_open);" },
    { key: "bindings", content: '{"gate_open":36}' },
  ]);
  await drafts.flush();
  assert.equal(drafts.status().canUndo, true);
  assert.equal(drafts.undo(), true);
  assert.deepEqual(drafts.changes(), [
    { key: "logic:1", content: "set(f36);" },
    { key: "bindings", content: "{}" },
  ]);
  assert.equal(drafts.status().canUndo, false);
  assert.equal(drafts.status().canRedo, true);
  assert.equal(drafts.redo(), true);
  assert.deepEqual(drafts.changes(), [
    { key: "logic:1", content: "set(gate_open);" },
    { key: "bindings", content: '{"gate_open":36}' },
  ]);
  drafts.undo();
  drafts.stage([{ key: "notes", content: "new edit" }]);
  assert.equal(drafts.status().canRedo, false);
  await drafts.flush();
  await drafts.clear();
  assert.equal(drafts.status().canUndo, false);
  drafts.dispose();
});

test("closing after draft Undo recovers every reverted document", async () => {
  const storage = journal();
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: "draft-undo-close",
    lifetime: "initial",
    journal: storage,
    read: () => "before",
  });
  await drafts.ready;
  drafts.stageTransaction([
    { key: "logic:1", content: "after" },
    { key: "bindings", content: "after" },
  ]);
  drafts.undo();
  drafts.dispose();
  const reopened = open("draft-undo-close", storage, undefined, () => "before");
  await reopened.ready;
  assert.deepEqual(
    reopened.changes().map(({ content }) => content),
    ["before", "before"],
  );
  await reopened.flush();
  await reopened.clear();
  reopened.dispose();
});

test("draft Undo keeps its transaction when writing is blocked", async () => {
  let writable = true;
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId: "draft-undo-blocked",
    lifetime: "initial",
    journal: journal(),
    canWrite: () => writable,
  });
  await drafts.ready;
  drafts.stageTransaction([{ key: "notes", content: "after" }]);
  writable = false;
  assert.throws(() => drafts.undo(), /another tab/);
  assert.equal(drafts.status().canUndo, true);
  assert.equal(drafts.changes()[0]?.content, "after");
  writable = true;
  drafts.undo();
  await drafts.flush();
  await drafts.clear();
  drafts.dispose();
});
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
function open(
  project: string,
  storage: ReturnType<typeof journal>,
  image?: string,
  read: (key: string) => string | undefined = noParts,
) {
  return openProjectDrafts({
    place: initialPlace,
    read,
    projectId: project,
    lifetime: "initial",
    journal: storage,
    ...(image !== undefined && { currentImage: () => image }),
  });
}

function captureDrafts(
  t: TestContext,
  projectId: string,
  storage: ReturnType<typeof journal>,
  base: {
    documents: Record<string, string>;
    image: string;
    history: Pick<ProjectHistoryState, "cursor" | "commits">;
  } = { documents: {}, image: "base", history: { cursor: null, commits: [] } },
) {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  installWebLocksFixture();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  t.after(() => {
    Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    if (storageDescriptor === undefined) Reflect.deleteProperty(globalThis, "localStorage");
    else Object.defineProperty(globalThis, "localStorage", storageDescriptor);
  });
  return async () => {
    // Let disposed editors finish releasing their Web Locks before Home reads.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return capturePartDraftRecovery(
      projectId,
      "initial",
      async () => {
        const manifest = `part-drafts/${projectId}`;
        const head = records.get(manifest);
        return {
          rows: readPartDraftKeys(head).map((key) => ({
            key,
            value: records.get(`${manifest}/${key}`),
          })),
          retired: readPartDraftRetirements(head),
        };
      },
      () => base,
    );
  };
}

test("a draft saves only its part and reopens without an update or history", async () => {
  const storage = journal();
  const drafts = open("draft-basic", storage);
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: "if (" }]);
  await drafts.flush();
  assert.equal(records.get("part-drafts/draft-basic/logic:1") !== undefined, true);
  assert.equal(records.get("draft-basic"), undefined);
  const reopened = open("draft-basic", storage);
  await reopened.ready;
  assert.equal(reopened.changes()[0]?.content, "if (");
});

test("a rejected draft write retains its journal and retries exact bytes", async () => {
  const storage = journal();
  const drafts = open("draft-refused", storage);
  await drafts.ready;
  drafts.stage([{ key: "view:1", content: Uint8Array.of(1, 2) }]);
  const set = records.set.bind(records);
  records.set = (key, value) => {
    if (key === "part-drafts/draft-refused/view:1") throw new Error("disk full");
    return set(key, value);
  };
  await assert.rejects(drafts.flush(), /disk full/);
  records.set = set;
  assert.ok(storage.length > 0);
  await drafts.flush();
  assert.deepEqual(drafts.changes()[0]?.content, Uint8Array.of(1, 2));
});

// Chromium refuses a write to a full browser with an error whose message is empty.
test("an edit the browser has no room for shows as not saved until it is stored", async (t) => {
  const drafts = open("draft-no-room", journal());
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "typed on a full browser" }]);
  const set = records.set.bind(records);
  const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === "part-drafts/draft-no-room/notes") throw new DOMException("", "QuotaExceededError");
    return set(key, value);
  });
  // Leaving Create would discard the edit, so the advice leads to a new tab and back.
  const message =
    "Your browser has no space left. Open this site in a new tab and remove a game you are done with. Then press Retry here.";
  await assert.rejects(drafts.flush(), { name: "QuotaExceededError", message });
  assert.equal(drafts.status().error, message);
  assert.equal(drafts.status().pending, true);

  refuse.mock.restore();
  await drafts.flush();
  assert.deepEqual([drafts.status().error, drafts.status().pending], ["", false]);
  drafts.dispose();
});

test("two tabs cannot overwrite an unseen draft of the same part", async () => {
  const storage = journal();
  const first = open("draft-tabs", storage);
  const second = open("draft-tabs", storage);
  await Promise.all([first.ready, second.ready]);
  first.stage([{ key: "notes", content: "first tab" }]);
  second.stage([{ key: "notes", content: "second tab" }]);
  await first.flush();
  await assert.rejects(second.flush(), /another tab/);
  assert.equal(first.changes()[0]?.content, "first tab");
  assert.equal(second.changes()[0]?.content, "second tab");
});

test("reopening recovers the edited part when the page closes before a write commits", async () => {
  const storage = journal();
  const drafts = open("draft-close", storage);
  await drafts.ready;
  drafts.stage([{ key: "picture:1", content: "vis 4\nend\n" }]);
  // The page disappears with the synchronous journal, before its debounce drains.
  drafts.dispose();
  const reopened = open("draft-close", storage);
  await reopened.ready;
  assert.equal(reopened.changes()[0]?.content, "vis 4\nend\n");
  await reopened.flush();
  await reopened.clear();
  assert.deepEqual(reopened.changes(), []);
});

test("a refused recovery journal keeps the editor content until IndexedDB saves it", async () => {
  const storage = journal();
  storage.setItem = () => {
    throw new Error("journal full");
  };
  const drafts = open("draft-journal-full", storage);
  await drafts.ready;
  assert.doesNotThrow(() => drafts.stage([{ key: "notes", content: "kept in editor" }]));
  assert.equal(drafts.changes()[0]?.content, "kept in editor");
  assert.match(drafts.status().error, /recovery copy/);
  await drafts.flush();
  assert.equal(drafts.status().error, "");
  const reopened = open("draft-journal-full", journal());
  await reopened.ready;
  assert.equal(reopened.changes()[0]?.content, "kept in editor");
});

test("discard removes a rejected draft without writing it first", async () => {
  const storage = journal();
  const drafts = open("draft-discard", storage);
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: "broken source" }]);
  const set = records.set.bind(records);
  records.set = (key, value) => {
    if (key === "part-drafts/draft-discard/logic:1") throw new Error("part write refused");
    return set(key, value);
  };
  try {
    await assert.rejects(drafts.flush(), /part write refused/);
    await drafts.clear();
    assert.deepEqual(drafts.changes(), []);
    assert.equal(storage.length, 0);
  } finally {
    records.set = set;
  }
});

test("retry saves the latest draft after a refused journal replacement, even when the editor closes before acknowledgment", async (t) => {
  const projectId = "retry-refused-journal-replacement";
  const storage = journal();
  const drafts = open(projectId, storage);
  t.after(() => drafts.dispose());
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "First draft" }]);
  const key = storage.key(0)!;
  const full = t.mock.method(storage, "setItem", () => {
    throw new DOMException("Journal full", "QuotaExceededError");
  });
  drafts.stage([{ key: "notes", content: "Second draft" }]);
  const set = records.set.bind(records);
  const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/notes`)
      throw new DOMException("Storage full", "QuotaExceededError");
    return set(key, value);
  });
  await assert.rejects(drafts.flush(), { name: "QuotaExceededError" });
  refuse.mock.restore();
  const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/notes`) drafts.dispose();
    return set(key, value);
  });
  await drafts.flush();
  close.mock.restore();
  full.mock.restore();
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.changes(), [{ key: "notes", content: "Second draft" }]);
  assert.equal(reopened.status().error, "");
  assert.equal(storage.getItem(key), null);
});

for (const closeBeforeAcknowledgment of [false, true])
  test(`Discard retires the earlier recovery copy after a refused replacement${closeBeforeAcknowledgment ? " even when the editor closes before acknowledgment" : ""}`, async (t) => {
    const projectId = `discard-refused-replacement-${closeBeforeAcknowledgment}`;
    const storage = journal();
    const drafts = open(projectId, storage);
    const other = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId,
      lifetime: "initial",
      journal: storage,
      delay: 60_000,
    });
    t.after(() => {
      drafts.dispose();
      other.dispose();
    });
    await drafts.ready;
    await other.ready;
    drafts.stage([{ key: "notes", content: "First draft" }]);
    const key = storage.key(0)!;
    const raw = storage.getItem(key);
    assert.ok(raw?.includes("First draft"));
    const full = t.mock.method(storage, "setItem", () => {
      throw new DOMException("Journal full", "QuotaExceededError");
    });
    drafts.stage([{ key: "notes", content: "Second draft" }]);
    full.mock.restore();
    const set = records.set.bind(records);
    const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (String(key).startsWith(`part-drafts/${projectId}`))
        throw new DOMException("Storage full", "QuotaExceededError");
      return set(key, value);
    });
    await assert.rejects(drafts.flush(), { name: "QuotaExceededError" });
    await assert.rejects(drafts.clear(), { name: "QuotaExceededError" });
    assert.equal(storage.getItem(key), raw, "a rejected Discard leaves the recovery copy");
    assert.deepEqual(drafts.changes(), [{ key: "notes", content: "Second draft" }]);
    refuse.mock.restore();
    other.stage([{ key: "logic:1", content: "Independent draft" }]);
    const independentKey = storage.key(1)!;
    const independentRaw = storage.getItem(independentKey);
    assert.ok(independentRaw?.includes("Independent draft"));
    const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (closeBeforeAcknowledgment && key === `part-drafts/${projectId}`) drafts.dispose();
      return set(key, value);
    });
    await drafts.clear();
    close.mock.restore();
    if (!closeBeforeAcknowledgment) assert.equal(storage.getItem(key), null);
    drafts.dispose();
    const reopened = open(projectId, storage);
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), []);
    assert.equal(storage.getItem(key), null);
    assert.equal(storage.getItem(independentKey), independentRaw);
  });

for (const disposed of [false, true])
  test(`a ${disposed ? "disposed" : "superseded"} store cannot discard the draft its successor opens`, async (t) => {
    const projectId = `draft-discard-retired-${disposed}`;
    const storage = journal();
    let successor: ReturnType<typeof open> | undefined;
    const previous = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId,
      lifetime: "initial",
      journal: storage,
      canWrite: () => disposed || successor === undefined,
    });
    const content = Uint8Array.of(1, 2, 255);
    await previous.ready;
    previous.stage([{ key: "view:1", content }]);
    await previous.flush();
    const get = records.get.bind(records);
    t.mock.method(records, "get", (key: IDBValidKey) => {
      if (key === `part-drafts/${projectId}/view:1` && successor === undefined) {
        if (disposed) previous.dispose();
        successor = open(projectId, storage);
      }
      return get(key);
    });
    const result = await previous.clear().catch((error: unknown) => error);
    assert.ok(successor);
    await successor.ready;
    successor.dispose();
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: "view:1", content }]);
      assert.match(String(result), disposed ? /open this project again/i : /another tab/);
    } finally {
      previous.dispose();
      reopened.dispose();
    }
  });

test("discard checks the project lifetime within its storage transaction", async (t) => {
  const projectId = "draft-discard-lifetime";
  const manifest = `part-drafts/${projectId}`;
  const drafts = open(projectId, journal());
  const content = Uint8Array.of(3, 5, 8);
  await drafts.ready;
  drafts.stage([{ key: "view:1", content }]);
  await drafts.flush();
  const get = records.get.bind(records);
  t.mock.method(records, "get", (key: IDBValidKey) => {
    if (key === manifest) {
      const lifetimeKey = `lifetime/${projectId}`;
      records.set(lifetimeKey, { projectId: lifetimeKey, epoch: "successor", deleted: false });
    }
    return get(key);
  });
  try {
    const result = await drafts.clear().catch((error: unknown) => error);
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: "view:1", content }]);
      assert.match(String(result), /removed game/);
    } finally {
      reopened.dispose();
    }
  } finally {
    drafts.dispose();
  }
});

test("discard refuses a different tab's newer draft receipt", async () => {
  const projectId = "draft-discard-conflict";
  const first = open(projectId, journal());
  await first.ready;
  first.stage([{ key: "notes", content: "first draft" }]);
  await first.flush();
  const second = open(projectId, journal());
  try {
    await second.ready;
    second.stage([{ key: "notes", content: "another tab's draft" }]);
    await second.flush();
    await assert.rejects(first.clear(), /A draft changed in another tab/);
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: "notes", content: "another tab's draft" }]);
    } finally {
      reopened.dispose();
    }
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("a Discard that the browser refuses leaves the edits and their Undo steps", async (t) => {
  const storage = journal();
  const drafts = open("draft-discard-refused", storage, undefined, () => "game");
  t.after(() => drafts.dispose());
  await drafts.ready;
  drafts.stageTransaction([{ key: "notes", content: "one" }]);
  drafts.stageTransaction([{ key: "logic:1", content: "two" }]);
  await drafts.flush();
  const set = records.set.bind(records);
  const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (String(key).startsWith("part-drafts/draft-discard-refused"))
      throw new Error("Storage full");
    return set(key, value);
  });
  const edits = drafts.changes();
  await assert.rejects(drafts.discard(), /Storage full/);
  assert.deepEqual(drafts.changes(), edits);
  refuse.mock.restore();
  assert.equal(drafts.undo(), true);
  assert.equal(drafts.changes().find(({ key }) => key === "logic:1")!.content, "game");
  assert.equal(await drafts.redo(), true);

  // Redo of a Discard that is refused leaves the edits, and can be pressed again.
  assert.equal(await drafts.discard(), true);
  assert.deepEqual(drafts.changes(), []);
  assert.equal(drafts.undo(), true);
  await drafts.flush();
  const again = t.mock.method(records, "delete", () => {
    throw new Error("Storage full");
  });
  await assert.rejects(async () => drafts.redo(), /Storage full/);
  assert.deepEqual(drafts.changes(), edits);
  again.mock.restore();
  assert.equal(await drafts.redo(), true);
  assert.deepEqual(drafts.changes(), []);
  assert.equal(drafts.undo(), true);
  assert.deepEqual(drafts.changes(), edits);
  await drafts.flush();
});

// Two tabs edited the same part and both closed. The project then opened locked every time,
// because Discard refused the closed tab's edit. A tab that is still open keeps its protection.
test("Discard works once the tab that left another version of an edit is closed", async (t) => {
  const projectId = "discard-closed-tab";
  const storage = journal();
  const first = open(projectId, storage, "base");
  t.after(() => first.dispose());
  await first.ready;
  first.stage([{ key: "notes", content: "first" }]);
  await first.flush();
  const second = open(projectId, storage, "base");
  t.after(() => second.dispose());
  await second.ready;
  second.stage([{ key: "notes", content: "first, then the second tab" }]);
  await second.flush();
  first.stage([{ key: "notes", content: "first, then the first tab" }]);
  await assert.rejects(first.flush(), /changed in another tab/);

  // The first tab is still open: a third page neither shows nor discards its edit.
  const beside = open(projectId, storage, "base");
  t.after(() => beside.dispose());
  await beside.ready;
  assert.deepEqual(beside.leftovers(), []);
  await assert.rejects(beside.clear(), /A draft changed in another tab/);
  assert.equal(storage.length, 1);
  beside.dispose();

  first.dispose();
  second.dispose();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const reopened = open(projectId, storage, "base");
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.equal(reopened.status().conflict, true);
  assert.equal(
    reopened.status().error,
    "A draft changed in another tab that is now closed. Download your unsaved edits to keep both versions, then choose Discard changes.",
  );
  assert.deepEqual(reopened.changes(), [{ key: "notes", content: "first, then the second tab" }]);
  assert.deepEqual(reopened.leftovers(), [{ key: "notes", content: "first, then the first tab" }]);
  assert.throws(() => reopened.undo(), /tab that is now closed\. Download your unsaved edits/);
  // Undo could not bring back both versions, so this Discard waits for the creator's yes.
  assert.equal(await reopened.discard(), false);
  assert.equal(reopened.leftovers().length, 1);
  assert.equal(reopened.changes().length, 1);

  await reopened.clear();
  assert.deepEqual(reopened.changes(), []);
  assert.deepEqual(reopened.leftovers(), []);
  assert.equal(reopened.status().conflict, false);
  assert.equal(reopened.status().error, "");
  assert.equal(storage.length, 0, "the closed tab's journal is gone");
  // The project is editable again, and stays so the next time it opens.
  reopened.stage([{ key: "notes", content: "a fresh start" }]);
  await reopened.flush();
  reopened.dispose();
  const again = open(projectId, storage, "base");
  t.after(() => again.dispose());
  await again.ready;
  assert.equal(again.status().conflict, false);
  assert.deepEqual(again.changes(), [{ key: "notes", content: "a fresh start" }]);
});

for (const relation of ["child", "sibling", "branch from an ancestor"] as const)
  test(`Discard preserves a ${relation} journal beside the saved draft`, async (t) => {
    const projectId = `discard-mixed-journals-${relation.split(" ")[0]}`;
    const storage = journal();
    const writer = open(projectId, storage);
    const competitor = open(projectId, storage);
    t.after(() => writer.dispose());
    t.after(() => competitor.dispose());
    await Promise.all([writer.ready, competitor.ready]);
    if (relation === "branch from an ancestor") {
      writer.stage([{ key: "notes", content: "shared starting text" }]);
      await writer.flush();
      const stale = open(projectId, storage);
      t.after(() => stale.dispose());
      await stale.ready;
      stale.stage([{ key: "notes", content: "an earlier branch of the edit" }]);
      writer.stage([{ key: "notes", content: "another saved revision" }]);
      await writer.flush();
    }
    if (relation === "sibling") competitor.stage([{ key: "notes", content: "a parallel edit" }]);
    writer.stage([{ key: "notes", content: "saved text" }]);
    await writer.flush();
    const discarder = open(projectId, storage);
    t.after(() => discarder.dispose());
    await discarder.ready;
    if (relation === "child") writer.stage([{ key: "notes", content: "new typing" }]);
    const foreign = storage.key(0)!;
    const before = storage.getItem(foreign);
    assert.ok(before);
    await assert.rejects(discarder.clear(), /A draft changed in another tab/);
    assert.deepEqual(discarder.changes(), [{ key: "notes", content: "saved text" }]);
    assert.equal(storage.getItem(foreign), before);
    if (relation === "child") {
      writer.dispose();
      discarder.dispose();
      const reopened = open(projectId, storage);
      t.after(() => reopened.dispose());
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: "notes", content: "new typing" }]);
      await reopened.flush();
    }
  });

test("Discard retires the saved receipt still journaled by an open tab", async (t) => {
  const projectId = "discard-open-tabs-saved-journal";
  const storage = journal();
  const capture = captureDrafts(t, projectId, storage);
  const writer = open(projectId, storage, "base");
  t.after(() => writer.dispose());
  await writer.ready;
  writer.stage([{ key: "notes", content: "discard this text" }]);
  const refuse = t.mock.method(storage, "removeItem", () => {
    throw new Error("journal removal refused");
  });
  await assert.rejects(writer.flush(), /journal removal refused/);
  const discarder = open(projectId, storage);
  t.after(() => discarder.dispose());
  await discarder.ready;
  await discarder.clear();
  assert.equal(storage.length, 1, "Discard leaves the other tab's journal under its lock");
  writer.dispose();
  discarder.dispose();
  refuse.mock.restore();
  const backup = await capture();
  assert.ok(backup && backup !== "unconfirmed");
  assert.deepEqual(backup.recovery.changes, []);
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.changes(), []);
  assert.equal(storage.length, 0);
});

for (const next of ["retry", "close", "unrelated discard"] as const)
  test(`typing after Discard samples a saved journal survives ${next}`, async (t) => {
    const projectId = `discard-late-foreign-typing-${next.split(" ")[0]}`;
    const storage = journal();
    const capture = captureDrafts(t, projectId, storage);
    const writer = open(projectId, storage, "base");
    t.after(() => writer.dispose());
    await writer.ready;
    writer.stage([{ key: "notes", content: "first" }]);
    const path = storage.key(0)!;
    const refuse = t.mock.method(storage, "removeItem", () => {
      throw new Error("journal removal refused");
    });
    await assert.rejects(writer.flush(), /journal removal refused/);
    refuse.mock.restore();
    const discarder = open(projectId, storage);
    t.after(() => discarder.dispose());
    await discarder.ready;
    const set = records.set.bind(records);
    const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === `part-drafts/${projectId}`) {
        writer.stage([{ key: "notes", content: "new typing" }]);
        discarder.dispose();
        if (next === "close") writer.dispose();
      }
      return set(key, value);
    });
    await discarder.clear();
    close.mock.restore();
    assert.match(
      storage.getItem(path) ?? "",
      /new typing/,
      "cleanup leaves the replacement journal",
    );
    if (next === "retry") await writer.flush();
    if (next === "unrelated discard") {
      const unrelated = open(projectId, storage, "base");
      t.after(() => unrelated.dispose());
      await unrelated.ready;
      unrelated.stage([{ key: "logic:1", content: "discard a different part" }]);
      await unrelated.flush();
      await unrelated.clear();
      unrelated.dispose();
    }
    writer.dispose();
    const backup = await capture();
    assert.ok(backup && backup !== "unconfirmed");
    assert.deepEqual(
      backup.recovery.changes.map(({ key, content }) => ({ key, content })),
      [{ key: "notes", content: "new typing" }],
    );
    const reopened = open(projectId, storage);
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "notes", content: "new typing" }]);
    await reopened.flush();
    assert.equal(storage.length, 0);
  });

// A Project file takes each unsaved edit the way the workspace takes it when the project opens.
test("a Project file keeps, merges, drops or leaves waiting each edit typed over an earlier game", async (t) => {
  const projectId = "capture-earlier-game";
  const storage = journal();
  const world = (rooms: Record<string, string>) => JSON.stringify({ rooms });
  const earlier: Record<string, string> = {
    "logic:1": "one",
    "logic:2": "two",
    "logic:3": "three",
    world: world({ 1: "Meadow" }),
  };
  const writer = open(projectId, storage, "earlier", (key) => earlier[key]);
  await writer.ready;
  writer.stage([{ key: "logic:1", content: "one, mine" }]);
  writer.stage([{ key: "logic:2", content: "two, mine" }]);
  writer.stage([{ key: "logic:3", content: "three, mine" }]);
  writer.stage([{ key: "world", content: world({ 1: "Meadow", 5: "Mine" }) }]);
  await writer.flush();
  writer.dispose();
  // An edit the game took in an Update keeps its record. Its text is the game's part again.
  const row = `part-drafts/${projectId}/logic:3`;
  records.set(row, { ...(records.get(row) as object), content: "three" });

  const capture = captureDrafts(t, projectId, storage, {
    documents: {
      "logic:1": "one",
      "logic:2": "two, the game's",
      "logic:3": "three, the game's",
      world: world({ 1: "Meadow", 7: "The game's" }),
    },
    image: "later",
    history: { cursor: null, commits: [] },
  });
  const captured = await capture();
  assert.ok(captured && captured !== "unconfirmed");
  assert.deepEqual(
    Object.fromEntries(captured.recovery.changes.map(({ key, content }) => [key, content])),
    { "logic:1": "one, mine", world: world({ 1: "Meadow", 5: "Mine", 7: "The game's" }) },
  );
  assert.deepEqual(captured.waiting, ["logic:2"]);
  // A second look at unchanged storage agrees, so the download is not reported as changed.
  const again = await capture();
  assert.ok(again && again !== "unconfirmed");
  assert.equal(again.receipts, captured.receipts);
});

// Rule: a part that shows two versions in Create is left out of a Project file and named
// there, also when its edit was set apart from a change the game made while the page was open.
test("a Project file leaves out and names an edit set apart from the game's change", async (t) => {
  const projectId = "capture-set-apart";
  const storage = journal();
  const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join("");
  const original = text("one", "two", "three", "four", "five");
  const mine = text("one", "two", "three", "four", "MINE");
  const games = text("AGENT", "two", "three", "four", "five");
  const parts: Record<string, string> = { "logic:1": original };
  let image = "before";
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: (key) => parts[key],
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: () => image,
  });
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: mine }]);
  drafts.endTyping();
  // The game changes another line, and the two are combined. The creator takes that back.
  const before = { documentId: image, world: undefined, read: () => original };
  parts["logic:1"] = games;
  image = "after";
  drafts.rebase(before, { documentId: image, world: undefined, read: () => games });
  assert.deepEqual(drafts.status().combined, ["logic:1"]);
  drafts.separate("logic:1");
  assert.deepEqual(drafts.waiting(), [{ key: "logic:1", content: mine }]);
  await drafts.flush();
  drafts.dispose();

  const captured = await captureDrafts(t, projectId, storage, {
    documents: { "logic:1": games },
    image,
    history: { cursor: null, commits: [] },
  })();
  assert.ok(captured && captured !== "unconfirmed");
  assert.deepEqual(captured.recovery.changes, []);
  assert.deepEqual(captured.waiting, ["logic:1"]);
});

test("Retry retires the exact journal recovered from a previous editor if the page closes during commit", async (t) => {
  const projectId = "retry-recovered-journal-close";
  const storage = journal();
  const capture = captureDrafts(t, projectId, storage);
  const writer = open(projectId, storage, "base");
  t.after(() => writer.dispose());
  await writer.ready;
  writer.stage([{ key: "notes", content: "first" }]);
  writer.dispose();
  const originalKey = storage.key(0)!;
  const original = storage.getItem(originalKey);
  const full = t.mock.method(storage, "setItem", () => {
    throw new DOMException("Journal full", "QuotaExceededError");
  });
  const recovered = open(projectId, storage, "base");
  t.after(() => recovered.dispose());
  await recovered.ready;
  assert.deepEqual(recovered.changes(), [{ key: "notes", content: "first" }]);
  recovered.stage([{ key: "notes", content: "second" }]);
  const set = records.set.bind(records);
  const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/notes`) recovered.dispose();
    return set(key, value);
  });
  await recovered.flush();
  close.mock.restore();
  full.mock.restore();
  assert.equal(storage.getItem(originalKey), original, "the page closed before journal cleanup");
  const backup = await capture();
  assert.ok(backup && backup !== "unconfirmed");
  assert.deepEqual(
    backup.recovery.changes.map(({ key, content }) => ({ key, content })),
    [{ key: "notes", content: "second" }],
  );
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.changes(), [{ key: "notes", content: "second" }]);
  await reopened.flush();
  assert.equal(storage.length, 0);
});

test("Change number refuses to replace a newer draft at the destination in another tab", async () => {
  const projectId = "draft-renumber-destination-conflict";
  const first = open(projectId, journal());
  await first.ready;
  first.stage([{ key: "logic:1", content: "applied source" }]);
  await first.flush();
  const version = first.editVersion();
  const second = open(projectId, journal());
  try {
    await second.ready;
    second.stage([{ key: "logic:2", content: "other tab" }]);
    await second.flush();
    first.stage([{ key: "logic:1", content: "later source" }]);
    await first.flush();
    await assert.rejects(
      first.clear(version, { from: "logic:1", to: "logic:2" }),
      /A draft changed in another tab/,
    );
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [
        { key: "logic:1", content: "later source" },
        { key: "logic:2", content: "other tab" },
      ]);
    } finally {
      reopened.dispose();
    }
  } finally {
    first.dispose();
    second.dispose();
  }
});

test("Update keeps edits made while the game save is pending and leaves them undoable", async () => {
  const projectId = "draft-update-pending";
  const drafts = open(projectId, journal());
  await drafts.ready;
  try {
    drafts.stage([{ key: "view:1", content: Uint8Array.of(1) }]);
    await drafts.flush();
    const updateVersion = drafts.editVersion();
    drafts.stageTransaction([{ key: "view:1", content: Uint8Array.of(2) }]);
    await drafts.flush();
    await drafts.clear(updateVersion);
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: "view:1", content: Uint8Array.of(2) }]);
    } finally {
      reopened.dispose();
    }
    assert.equal(drafts.undo(), true);
    assert.deepEqual(drafts.changes(), [{ key: "view:1", content: Uint8Array.of(1) }]);
  } finally {
    drafts.dispose();
  }
});

for (const next of ["retry", "close", "renumber"] as const)
  test(`an unapplied note in another tab survives accepted draft cleanup (${next})`, async (t) => {
    const projectId = `update-with-other-tab-draft-${next}`;
    const manifest = `part-drafts/${projectId}`;
    const storage = journal();
    const capture = captureDrafts(t, projectId, storage);
    const updater = open(projectId, storage, "base");
    t.after(() => updater.dispose());
    await updater.ready;
    const move = next === "renumber" ? { from: "view:1", to: "view:2" } : undefined;
    updater.stageTransaction([
      { key: "notes", content: "Accepted notes" },
      ...(move === undefined ? [] : [{ key: move.from, content: Uint8Array.of(1) }]),
    ]);
    await updater.flush();
    const version = updater.editVersion();

    const other = open(projectId, storage, "base");
    t.after(() => other.dispose());
    await other.ready;
    const pending = { key: "notes", content: "Another tab's continued typing" };
    other.stage([pending]);
    const path = storage.key(0)!;
    const original = storage.getItem(path);
    assert.ok(original);
    const set = records.set.bind(records);
    const refuse = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === `${manifest}/notes`) throw new Error("Draft write refused");
      return set(key, value);
    });
    await assert.rejects(other.flush(), /Draft write refused/);
    refuse.mock.restore();

    if (next === "close") {
      // The accepted page can still have a journal from rebasing on the Update.
      updater.rebase(gameStep("base", undefined), gameStep("update", undefined));
      const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
        if (key === manifest) updater.dispose();
        return set(key, value);
      });
      await updater.clear(version);
      close.mock.restore();
      assert.equal(storage.length, 2, "the page closed before removing its settled journal");
    } else {
      await updater.clear(version, move);
      assert.deepEqual(updater.changes(), []);
    }

    assert.equal(storage.getItem(path), original);
    if (next === "retry") await other.flush();
    other.dispose();
    const backup = await capture();
    assert.ok(backup && backup !== "unconfirmed");
    assert.deepEqual(
      backup.recovery.changes.map(({ key, content }) => ({ key, content })),
      [pending],
    );
    const reopened = open(projectId, storage, "base");
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [pending]);
    await reopened.flush();
    assert.equal(storage.length, 0);
  });

test("a later unrelated edit cannot bring back the drafts applied by Change number", async () => {
  const projectId = "draft-renumber-unrelated-edit";
  let image = "before";
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: journal(),
    currentImage: () => image,
  });
  try {
    await drafts.ready;
    drafts.stageTransaction([
      { key: "view:1", content: Uint8Array.of(1) },
      { key: "logic:1", content: "applied source" },
    ]);
    const version = drafts.editVersion();
    drafts.stage([{ key: "notes", content: "later notes" }]);
    image = "after";
    drafts.rebase(gameStep("before", undefined), gameStep(image, undefined));
    await drafts.flush();
    await drafts.clear(version, { from: "view:1", to: "view:2" });
    const reopened = open(projectId, journal());
    try {
      await reopened.ready;
      const later = [{ key: "notes", content: "later notes" }];
      assert.deepEqual(drafts.changes(), later);
      assert.deepEqual(reopened.changes(), later);
      assert.equal(drafts.undo(), true);
      assert.equal(drafts.undo(), false);
      assert.deepEqual(drafts.changes(), [{ key: "notes", content: null }]);
    } finally {
      reopened.dispose();
    }
  } finally {
    drafts.dispose();
  }
});

test("a later edit to a renumbered resource follows its new number through Undo and Redo", async () => {
  const projectId = "draft-renumber-later-edit";
  const storage = journal();
  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId,
    lifetime: "initial",
    journal: storage,
    read: (key) => (key === "logic:2" ? "renumbered source" : undefined),
  });
  try {
    await drafts.ready;
    drafts.stage([{ key: "logic:1", content: "applied source" }]);
    const version = drafts.editVersion();
    drafts.stage([{ key: "logic:1", content: "later source" }]);
    await drafts.flush();
    await drafts.clear(version, { from: "logic:1", to: "logic:2" });
    assert.deepEqual(drafts.changes(), [{ key: "logic:2", content: "later source" }]);
    // A second tab reads the committed move without the first tab's recovery journal.
    const moved = (key: string) => (key === "logic:2" ? "renumbered source" : undefined);
    const otherTab = open(projectId, journal(), undefined, moved);
    try {
      await otherTab.ready;
      assert.deepEqual(otherTab.changes(), [{ key: "logic:2", content: "later source" }]);
    } finally {
      otherTab.dispose();
    }
    assert.equal(drafts.undo(), true);
    assert.deepEqual(drafts.changes(), [{ key: "logic:2", content: "renumbered source" }]);
    assert.equal(drafts.undo(), false);
    assert.equal(drafts.redo(), true);
    assert.deepEqual(drafts.changes(), [{ key: "logic:2", content: "later source" }]);
  } finally {
    drafts.dispose();
  }
  const reopened = open(projectId, storage, undefined, (key) =>
    key === "logic:2" ? "renumbered source" : undefined,
  );
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "logic:2", content: "later source" }]);
    await reopened.flush();
    assert.equal(records.has(`part-drafts/${projectId}/logic:1`), false);
  } finally {
    reopened.dispose();
  }
});

test("another tab cannot clean up a number change while a copied recovery journal is owned", async (t) => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  installWebLocksFixture();
  t.after(() => Object.defineProperty(globalThis, "navigator", navigatorDescriptor));
  const projectId = "draft-renumber-copied-journal";
  const storage = journal();
  const operation = { from: "logic:1", to: "logic:2", commit: "move", before: "old", after: "new" };
  let image = operation.before;
  const input = {
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: () => image,
  };
  const first = openProjectDrafts(input);
  t.after(() => first.dispose());
  await first.ready;
  first.stage([{ key: operation.from, content: "applied source" }]);
  await first.prepareRenumber(operation, first.editVersion());
  image = operation.after;
  first.stage([{ key: operation.from, content: "later source" }]);
  const originalKey = storage.key(0)!;
  const originalOwner = originalKey.slice(0, originalKey.lastIndexOf("/"));
  const copiedOwner = `${originalOwner.slice(0, originalOwner.lastIndexOf("/") + 1)}${crypto.randomUUID()}`;
  // The earlier recovery sequence could leave the copy under a different tab's lock.
  storage.setItem(`${copiedOwner}/${operation.from}`, storage.getItem(originalKey)!);
  storage.removeItem(originalKey);
  first.dispose();
  const copied = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const claim = navigator.locks.request(copiedOwner, () => {
    copied.resolve();
    return release.promise;
  });
  const reopen = () =>
    openProjectDrafts({
      ...input,
      savedHistory: {
        cursor: operation.commit,
        commits: [
          {
            id: operation.commit,
            parent: null,
            label: "Change number",
            origin: "logic",
            author: "creator",
            time: 0,
            documents: {},
            changed: [operation.from, operation.to],
          },
        ],
      },
    });
  try {
    await copied.promise;
    const other = reopen();
    try {
      await other.ready;
      assert.equal(
        records.has(`part-drafts/${projectId}/${operation.from}`),
        true,
        "the owned copy still needs its stored parent",
      );
      await assert.rejects(other.flush(), /another tab/);
    } finally {
      other.dispose();
    }
  } finally {
    release.resolve();
    await claim;
  }
  const remove = records.delete.bind(records);
  let originalLockWasFree: Promise<boolean> | undefined;
  const refuse = t.mock.method(records, "delete", (key: IDBValidKey) => {
    if (key === `part-drafts/${projectId}/${operation.from}`) {
      originalLockWasFree = navigator.locks.request(originalOwner, { ifAvailable: true }, Boolean);
      throw new Error("Draft cleanup failed");
    }
    return remove(key);
  });
  const recovered = reopen();
  try {
    await recovered.ready;
    assert.deepEqual(recovered.changes(), [{ key: operation.to, content: "later source" }]);
    assert.match(recovered.status().error, /Draft cleanup failed/);
    assert.equal(await originalLockWasFree, false, "cleanup still holds the original claim");
    recovered.stage([{ key: operation.to, content: "typed before closing" }]);
  } finally {
    recovered.dispose();
    refuse.mock.restore();
  }
  const finished = reopen();
  try {
    await finished.ready;
    assert.deepEqual(finished.changes(), [{ key: operation.to, content: "typed before closing" }]);
    await finished.flush();
    assert.equal(storage.length, 0);
  } finally {
    finished.dispose();
  }
});

function copyJournal(storage: ReturnType<typeof journal>, copy: ReturnType<typeof journal>) {
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index)!;
    copy.setItem(key, storage.getItem(key)!);
  }
}

function numberChange(
  projectId: string,
  useJournal = true,
  world?: { before: string; after: string },
) {
  const operation = { from: "logic:1", to: "logic:2", commit: "move", before: "old", after: "new" };
  const storage = journal();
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
  let image = operation.before;
  const input = {
    place: initialPlace,
    projectId,
    lifetime: "initial",
    ...(useJournal && { journal: storage }),
    currentImage: () => image,
    read: (key: string) =>
      key === "world" ? (image === operation.before ? world?.before : world?.after) : undefined,
  };
  const drafts = openProjectDrafts(input);
  return {
    drafts,
    operation,
    savedHistory,
    storage,
    save() {
      image = operation.after;
      drafts.rebase(
        gameStep(operation.before, world?.before),
        gameStep(operation.after, world?.after),
      );
    },
    reopen(recovery = storage, currentImage = input.currentImage) {
      return openProjectDrafts({
        ...input,
        currentImage,
        ...(useJournal && { journal: recovery }),
        savedHistory,
      });
    },
  };
}

for (const abort of [true, false])
  for (const stored of [false, true])
    test(`late typing follows a number change with no stored source (${abort ? "abort" : "commit"}, ${stored ? "stored" : "empty"} destination)`, async (t) => {
      const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
      installWebLocksFixture();
      t.after(() => Object.defineProperty(globalThis, "navigator", navigatorDescriptor));
      const projectId = `draft-renumber-absent-${abort}-${stored}`;
      const { drafts, operation, savedHistory, save, reopen, storage } = numberChange(projectId);
      t.after(() => drafts.dispose());
      await drafts.ready;
      if (stored) drafts.stage([{ key: operation.to, content: "applied destination" }]);
      const version = drafts.editVersion();
      await drafts.prepareRenumber(operation, version);
      save();
      drafts.stage([{ key: operation.from, content: "typed before cleanup" }]);
      const manifest = `part-drafts/${projectId}`;
      const recovery = journal();
      const set = records.set.bind(records);
      const cleanup = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
        if (key === manifest) {
          drafts.stage([{ key: operation.from, content: "typed during cleanup" }]);
          copyJournal(storage, recovery);
          drafts.dispose();
          if (abort) throw new Error("draft cleanup refused");
        }
        return set(key, value);
      });
      if (abort) await assert.rejects(drafts.clear(version, operation), /draft cleanup refused/);
      else await drafts.clear(version, operation);
      cleanup.mock.restore();
      assert.equal(records.has(`${manifest}/${operation.from}`), false);
      assert.equal(records.has(`${manifest}/${operation.to}`), !abort || stored);
      const rows = [operation.from, operation.to]
        .map((key) => ({
          key,
          value: records.get(`${manifest}/${key}`) as { receipt: string } | undefined,
        }))
        .filter(({ value }) => value !== undefined);
      const entries = new Map(
        Array.from({ length: recovery.length }, (_, index) => {
          const key = recovery.key(index)!;
          return [key, recovery.getItem(key)!];
        }),
      );
      const portable = await capturePartDraftRecovery(
        projectId,
        "initial",
        async () => ({ rows, retired: readPartDraftRetirements(undefined) }),
        () => ({
          documents: { [operation.to]: "Kept LOGIC" },
          image: operation.after,
          history: savedHistory,
        }),
        () => ({
          entries,
          knownReceipts: new Set(rows.map(({ value }) => value!.receipt)),
          blocked: false,
        }),
      );
      assert.ok(portable && portable !== "unconfirmed");
      assert.deepEqual(
        portable.recovery.changes.map(({ key, content }) => ({ key, content })),
        [{ key: operation.to, content: "typed during cleanup" }],
      );
      assert.equal(recovery.length, entries.size, "backup leaves each surviving journal intact");
      const editing = reopen(recovery);
      t.after(() => editing.dispose());
      await editing.ready;
      assert.deepEqual(editing.changes(), [{ key: operation.to, content: "typed during cleanup" }]);
      editing.stage([{ key: operation.to, content: "typed after reopening" }]);
      await editing.flush();
      editing.dispose();
      const reopened = reopen(recovery);
      t.after(() => reopened.dispose());
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [
        { key: operation.to, content: "typed after reopening" },
      ]);
      assert.equal(recovery.length, 0);
    });

for (const phase of ["no new typing", "typing during cleanup", "stale reopen", "journal full"])
  test(`notes survive a second close after number change recovery (${phase})`, async (t) => {
    const projectId = `draft-renumber-notes-${phase}`;
    const keepTyping = phase === "typing during cleanup";
    const { drafts, operation, save, reopen, storage } = numberChange(projectId);
    t.after(() => drafts.dispose());
    await drafts.ready;
    drafts.stage([{ key: operation.from, content: "applied source" }]);
    const version = drafts.editVersion();
    drafts.stage([{ key: "notes", content: "original notes" }]);
    await drafts.prepareRenumber(operation, version);
    const journalSet = storage.setItem.bind(storage);
    const refuse = t.mock.method(storage, "setItem", (key: string, value: string) => {
      if (key.endsWith("/notes")) throw new Error("notes journal refused");
      journalSet(key, value);
    });
    save();
    assert.equal(refuse.mock.calls.filter(({ error }) => error !== undefined).length, 1);
    drafts.dispose();
    if (phase !== "journal full") refuse.mock.restore();
    if (phase === "stale reopen") {
      const stale = reopen(storage, () => "another revision");
      await stale.ready;
      await assert.rejects(stale.flush(), /another tab/);
      stale.dispose();
    }

    const recovered = reopen();
    t.after(() => recovered.dispose());
    const remove = records.delete.bind(records);
    const cleanup = t.mock.method(records, "delete", (key: IDBValidKey) => {
      if (keepTyping && key === `part-drafts/${projectId}/${operation.from}`)
        recovered.stage([{ key: "notes", content: "typed during recovery" }]);
      return remove(key);
    });
    await recovered.ready;
    cleanup.mock.restore();
    if (phase === "journal full") {
      refuse.mock.restore();
      await recovered.flush();
    }
    assert.equal(recovered.status().error, "");
    const notes = [
      { key: "notes", content: keepTyping ? "typed during recovery" : "original notes" },
    ];
    assert.deepEqual(recovered.changes(), notes);
    recovered.dispose();

    const reopened = reopen();
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), notes);
    await reopened.flush();
    assert.equal(storage.length, 0);
  });

for (const refuseWrite of [false, true])
  test(`saved notes survive consecutive closes without a journal (${refuseWrite ? "retry after a refused write" : "first recovery succeeds"})`, async (t) => {
    const projectId = `draft-renumber-notes-no-journal-${refuseWrite}`;
    const { drafts, operation, save, reopen } = numberChange(projectId, false);
    t.after(() => drafts.dispose());
    await drafts.ready;
    drafts.stage([{ key: operation.from, content: "applied source" }]);
    await drafts.prepareRenumber(operation, drafts.editVersion());
    const notes = [{ key: "notes", content: "notes saved before the game changed" }];
    drafts.stage(notes);
    await drafts.flush();
    save();
    drafts.dispose();

    const recovered = reopen();
    t.after(() => recovered.dispose());
    const set = records.set.bind(records);
    const manifest = `part-drafts/${projectId}`;
    const write = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (refuseWrite && key === `${manifest}/notes`) throw new Error("notes write refused");
      return set(key, value);
    });
    await recovered.ready;
    write.mock.restore();
    assert.deepEqual(recovered.changes(), notes);
    if (refuseWrite) {
      assert.match(recovered.status().error, /notes write refused/);
      assert.equal(records.has(`${manifest}/${operation.from}`), true);
      await recovered.flush();
    }
    assert.equal(recovered.status().error, "");
    recovered.dispose();

    const reopened = reopen();
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), notes);
    await reopened.flush();
  });

for (const phase of [
  "abort",
  "empty abort",
  "commit",
  "acknowledged",
  "other tab",
  "first source edit",
  "edit after reopen",
] as const)
  test(`competing edits to both resource numbers survive cleanup (${phase})`, async (t) => {
    const projectId = `draft-renumber-competing-${phase}`;
    const { drafts, operation, save, reopen, storage } = numberChange(projectId);
    t.after(() => drafts.dispose());
    await drafts.ready;
    if (phase !== "empty abort") drafts.stage([{ key: operation.from, content: "applied source" }]);
    const version = drafts.editVersion();
    await drafts.prepareRenumber(operation, version);
    save();
    if (phase !== "first source edit")
      drafts.stage([{ key: operation.from, content: "late source" }]);
    if (phase !== "empty abort") await drafts.flush();
    const recovery = journal();
    const manifest = `part-drafts/${projectId}`;
    const set = records.set.bind(records);
    const cleanup = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === manifest) {
        if (phase === "first source edit")
          drafts.stage([{ key: operation.from, content: "late source" }]);
        drafts.stage([{ key: operation.to, content: "typed at destination" }]);
        if (phase !== "acknowledged") {
          copyJournal(storage, recovery);
          drafts.dispose();
        }
        if (phase === "abort" || phase === "empty abort") throw new Error("draft cleanup refused");
      }
      return set(key, value);
    });
    const conflict = /Both resource numbers have new drafts/;
    await assert.rejects(
      drafts.clear(version, operation),
      phase === "abort" || phase === "empty abort" ? /draft cleanup refused/ : conflict,
    );
    cleanup.mock.restore();
    let source = "late source";
    let destination = "typed at destination";
    if (phase === "acknowledged") {
      source = "typed at source after cleanup";
      drafts.stage([{ key: operation.from, content: source }]);
      await assert.rejects(drafts.flush(), conflict);
    }
    drafts.dispose();
    if (phase === "other tab") {
      const competing = reopen(journal());
      await competing.ready;
      competing.stage([{ key: operation.to, content: "unrelated replacement" }]);
      await competing.flush();
      competing.dispose();
    }

    const savedJournal = phase === "acknowledged" ? storage : recovery;
    const journalEntries = () =>
      Array.from({ length: savedJournal.length }, (_, index) => {
        const key = savedJournal.key(index)!;
        return [key, savedJournal.getItem(key)];
      });
    const originalEntries = journalEntries();
    const reopened = reopen(savedJournal);
    t.after(() => reopened.dispose());
    await reopened.ready;
    if (phase === "other tab") {
      assert.deepEqual(reopened.changes(), [
        { key: operation.to, content: "unrelated replacement" },
      ]);
      await assert.rejects(reopened.flush(), /another tab/);
      assert.ok(savedJournal.length > 0);
      return;
    }
    const changes = [
      { key: operation.from, content: source },
      { key: operation.to, content: destination },
    ];
    assert.deepEqual(
      reopened.changes().toSorted((a, b) => a.key.localeCompare(b.key)),
      changes,
    );
    assert.match(reopened.status().error, conflict);
    await assert.rejects(reopened.flush(), conflict);
    if (phase === "empty abort") {
      assert.equal(originalEntries.length, 2);
      assert.deepEqual(journalEntries(), originalEntries);
    }
    if (phase === "edit after reopen") {
      source = "typed at source after reopening";
      destination = "typed at destination after reopening";
      changes[0]!.content = source;
      changes[1]!.content = destination;
      reopened.stage(changes);
      await assert.rejects(reopened.flush(), conflict);
    }
    reopened.dispose();
    const reopenedAgain = reopen(savedJournal);
    t.after(() => reopenedAgain.dispose());
    await reopenedAgain.ready;
    assert.deepEqual(
      reopenedAgain.changes().toSorted((a, b) => a.key.localeCompare(b.key)),
      changes,
    );
    await assert.rejects(reopenedAgain.flush(), conflict);
    await reopenedAgain.clear();
    reopenedAgain.dispose();
    const discarded = reopen(savedJournal);
    t.after(() => discarded.dispose());
    await discarded.ready;
    await discarded.flush();
    assert.deepEqual(discarded.changes(), []);
  });

test("a fresh destination draft survives cleanup when the source has no late edits", async (t) => {
  const projectId = "draft-renumber-only-destination";
  const { drafts, operation, save, reopen, storage, savedHistory } = numberChange(projectId);
  const capture = captureDrafts(t, projectId, storage, {
    documents: {},
    image: operation.after,
    history: savedHistory,
  });
  t.after(() => drafts.dispose());
  await drafts.ready;
  drafts.stage([{ key: operation.from, content: "applied source" }]);
  const version = drafts.editVersion();
  await drafts.prepareRenumber(operation, version);
  save();
  const remove = records.delete.bind(records);
  const cleanup = t.mock.method(records, "delete", (key: IDBValidKey) => {
    if (key === `part-drafts/${projectId}/${operation.from}`)
      drafts.stage([{ key: operation.to, content: "only late edit" }]);
    return remove(key);
  });
  await drafts.clear(version, operation);
  cleanup.mock.restore();
  drafts.stageTransaction([
    { key: operation.from, content: "new source" },
    { key: "notes", content: "about the new source" },
  ]);
  const changes = [
    { key: operation.from, content: "new source" },
    { key: operation.to, content: "only late edit" },
    { key: "notes", content: "about the new source" },
  ];
  const backup = await capture();
  assert.ok(backup && backup !== "unconfirmed");
  assert.deepEqual(backup.recovery.groups, [[operation.from, "notes"]]);
  assert.deepEqual(
    backup.recovery.changes
      .map(({ key, content }) => ({ key, content }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    changes,
  );
  drafts.dispose();
  const reopened = reopen();
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(
    [...reopened.changes()].sort((a, b) => a.key.localeCompare(b.key)),
    changes,
  );
  await reopened.flush();
});

test("a refused number change reopens the world draft with its original room number", async () => {
  const projectId = "draft-renumber-refused-world";
  const storage = journal();
  const before = JSON.stringify({ rooms: { "1": { title: "Home" } }, facts: {} });
  const local = JSON.stringify({ rooms: { "1": { title: "Home" } }, facts: { clue: "Found" } });
  const after = JSON.stringify({ rooms: { "7": { title: "Home" } }, facts: { clue: "Found" } });
  let documentId = "before";
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: () => documentId,
  });
  try {
    await drafts.ready;
    drafts.stage([{ key: "world", content: local }]);
    await drafts.prepareRenumber(
      { from: "logic:1", to: "logic:7", commit: "number-change", before: "before", after: "after" },
      drafts.editVersion(),
    );
    // The edits move together until the number change is saved, so Discard asks first.
    assert.equal(await drafts.discard(), false);
    assert.deepEqual(drafts.changes(), [{ key: "world", content: local }]);
    documentId = "after";
    drafts.rebase(gameStep("before", before), gameStep("after", after));
    await drafts.flush();
  } finally {
    drafts.dispose();
  }
  documentId = "before";
  const reopened = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: () => documentId,
  });
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "world", content: local }]);
    await reopened.flush();
  } finally {
    reopened.dispose();
  }
});

test("a system rebase keeps the same Update eligible to clear the applied drafts", async () => {
  const projectId = "draft-update-rebase";
  const storage = journal();
  let image = "before";
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    currentImage: () => image,
  });
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "updated notes" }]);
  await drafts.flush();
  const updateVersion = drafts.editVersion();
  image = "after";
  drafts.rebase(gameStep("before", undefined), gameStep(image, undefined));
  await drafts.flush();
  await drafts.clear(updateVersion);
  drafts.dispose();
  const reopened = open(projectId, storage);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), []);
    assert.equal(storage.length, 0);
  } finally {
    reopened.dispose();
  }
});

for (const action of ["undo", "redo"] as const)
  test(`Update preserves ${action === "undo" ? "Undo" : "Redo"} performed while the game save is pending`, async () => {
    const projectId = `draft-update-${action}`;
    const drafts = openProjectDrafts({
      place: initialPlace,
      projectId,
      lifetime: "initial",
      journal: journal(),
      read: () => "before",
    });
    await drafts.ready;
    try {
      drafts.stage([{ key: "notes", content: "after" }]);
      if (action === "redo") drafts.undo();
      const updateVersion = drafts.editVersion();
      assert.equal(drafts[action](), true);
      await drafts.flush();
      await drafts.clear(updateVersion);
      const reopened = open(projectId, journal(), undefined, () => "before");
      try {
        await reopened.ready;
        assert.deepEqual(reopened.changes(), [
          { key: "notes", content: action === "undo" ? "before" : "after" },
        ]);
      } finally {
        reopened.dispose();
      }
    } finally {
      drafts.dispose();
    }
  });

for (const phase of [
  "reads",
  "commit",
  "refused commit",
  "another writer",
  "renumber commit",
] as const)
  test(`reopening after draft cleanup preserves the correct edit (${phase})`, async (t) => {
    const projectId = `draft-update-clear-${phase.replace(" ", "-")}`;
    const storage = journal();
    const drafts = open(projectId, storage);
    await drafts.ready;
    drafts.stage([{ key: "view:1", content: Uint8Array.of(1) }]);
    await drafts.flush();
    const updateVersion = drafts.editVersion();
    const manifest = `part-drafts/${projectId}`;
    const key = `${manifest}/view:1`;
    const move = phase === "renumber commit" ? { from: "view:1", to: "view:2" } : undefined;
    const content = Uint8Array.of(2, 3, 5);
    const unacknowledged = journal();
    let edited = false;
    if (phase === "reads") {
      const get = records.get.bind(records);
      t.mock.method(records, "get", (id: IDBValidKey) => {
        if (id === key && !edited) {
          edited = true;
          drafts.stage([{ key: "view:1", content }]);
        }
        return get(id);
      });
    } else {
      const remove = records.delete.bind(records);
      t.mock.method(records, "delete", (id: IDBValidKey) => {
        if (id === key) {
          edited = true;
          drafts.stage([{ key: "view:1", content }]);
          // A hard close leaves only the bytes written before oncomplete.
          const journalKey = storage.key(0)!;
          unacknowledged.setItem(journalKey, storage.getItem(journalKey)!);
          drafts.dispose();
        }
        return remove(id);
      });
    }
    try {
      if (phase === "refused commit") {
        const set = records.set.bind(records);
        const refuse = t.mock.method(records, "set", (id: IDBValidKey, value: unknown) => {
          if (id === manifest) throw new Error("draft deletion refused");
          return set(id, value);
        });
        await assert.rejects(drafts.clear(updateVersion), /draft deletion refused/);
        refuse.mock.restore();
      } else {
        await drafts.clear(updateVersion, move);
      }
      assert.ok(edited);
    } finally {
      drafts.dispose();
    }
    if (phase === "another writer") {
      const otherTab = open(projectId, journal());
      try {
        await otherTab.ready;
        otherTab.stage([{ key: "view:1", content: Uint8Array.of(9) }]);
        await otherTab.flush();
      } finally {
        otherTab.dispose();
      }
      const reopened = open(projectId, unacknowledged);
      try {
        await reopened.ready;
        assert.deepEqual(reopened.changes(), [{ key: "view:1", content: Uint8Array.of(9) }]);
        await assert.rejects(reopened.flush(), /A draft changed in another tab/);
        assert.equal(unacknowledged.length, 1);
      } finally {
        reopened.dispose();
      }
      return;
    }
    const remaining = phase === "reads" ? storage : unacknowledged;
    const reopened = open(projectId, remaining);
    try {
      await reopened.ready;
      assert.deepEqual(reopened.changes(), [{ key: move?.to ?? "view:1", content }]);
      await reopened.flush();
      assert.equal(remaining.length, 0);
    } finally {
      reopened.dispose();
    }
  });

test("unknown draft versions are rejected without rewriting their records", async () => {
  const raw = {
    projectId: "part-drafts/draft-future",
    format: "monotio.agi.part-drafts",
    version: 2,
    keys: [],
  };
  records.set(raw.projectId, raw);
  const drafts = open("draft-future", journal());
  await assert.rejects(drafts.ready, /newer app/);
  assert.deepEqual(records.get(raw.projectId), raw);
});

test("another open tab cannot adopt a journal whose draft is still being edited", async () => {
  const storage = journal();
  const first = open("draft-active", storage);
  await first.ready;
  first.stage([{ key: "notes", content: "private pending edit" }]);
  const second = open("draft-active", storage);
  await second.ready;
  assert.deepEqual(second.changes(), []);
  first.dispose();
  second.dispose();
  const reopened = open("draft-active", storage);
  await reopened.ready;
  assert.equal(reopened.changes()[0]?.content, "private pending edit");
  await reopened.flush();
});

test("reopening keeps the edit typed while its predecessor committed before a close", async (t) => {
  const projectId = "draft-close-during-persist";
  const storage = journal();
  const beforeClose = journal();
  const drafts = open(projectId, storage);
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "Editing" }]);
  const set = records.set.bind(records);
  const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/notes`) {
      drafts.stage([{ key: "notes", content: "Finished typing" }]);
      copyJournal(storage, beforeClose);
      drafts.dispose();
    }
    return set(key, value);
  });
  try {
    await drafts.flush();
  } finally {
    close.mock.restore();
    drafts.dispose();
  }
  const reopened = open(projectId, beforeClose);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: "notes", content: "Finished typing" }]);
    await reopened.flush();
    assert.equal(beforeClose.length, 0);
  } finally {
    reopened.dispose();
  }
});

test("closing before Discard acknowledges a never-flushed draft does not restore it", async (t) => {
  const projectId = "discard-unflushed-before-close";
  const storage = journal();
  const beforeClose = journal();
  const drafts = open(projectId, storage);
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "Discard this edit" }]);
  const set = records.set.bind(records);
  const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}`) {
      copyJournal(storage, beforeClose);
      drafts.dispose();
    }
    return set(key, value);
  });
  try {
    await drafts.clear();
  } finally {
    close.mock.restore();
    drafts.dispose();
  }
  assert.equal(beforeClose.length, 1, "the page closed before it could retire the journal");
  const reopened = open(projectId, beforeClose);
  try {
    await reopened.ready;
    assert.deepEqual(reopened.changes(), []);
    assert.equal(beforeClose.length, 0);
  } finally {
    reopened.dispose();
  }
});

// A later update no longer makes the project read-only. An edit whose part the update left
// alone stays an ordinary edit. An edit whose part the update changed waits beside the game,
// and every other part stays editable.
for (const updated of ["another part", "the same part"] as const)
  test(`a recovered draft from an older update stays the creator's when the update changed ${updated}`, async () => {
    const projectId = `draft-old-update-${updated.replaceAll(" ", "-")}`;
    const storage = journal();
    const game: Record<string, string> = { "logic:1": "first update", "logic:2": "room two" };
    let image = "first-update";
    const input = {
      place: initialPlace,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
      read: (key: string) => game[key],
    };
    const first = openProjectDrafts(input);
    await first.ready;
    first.stage([{ key: "logic:1", content: "older pending edit" }]);
    first.dispose();
    game[updated === "the same part" ? "logic:1" : "logic:2"] = "newer update";
    image = "newer-update";

    const reopened = openProjectDrafts(input);
    try {
      await reopened.ready;
      const edit = { key: "logic:1", content: "older pending edit" };
      assert.equal(reopened.status().error, "");
      assert.equal(reopened.isBlocked(), false);
      if (updated === "the same part") {
        assert.deepEqual(reopened.waiting(), [edit]);
        assert.deepEqual(reopened.changes(), [], "the newer game is not replaced");
      } else {
        assert.deepEqual(reopened.waiting(), []);
        assert.deepEqual(reopened.changes(), [edit]);
      }
      reopened.stage([{ key: "notes", content: "typed after reopening" }]);
      await reopened.flush();
      assert.equal(
        (records.get(`part-drafts/${projectId}/notes`) as { content?: unknown }).content,
        "typed after reopening",
      );
    } finally {
      reopened.dispose();
    }
    const again = openProjectDrafts(input);
    try {
      await again.ready;
      assert.ok(
        [...again.changes(), ...again.waiting()].some(
          ({ content }) => content === "older pending edit",
        ),
        "the older edit outlives saving another part",
      );
    } finally {
      again.dispose();
    }
  });

test("typing while drafts open preserves the newer buffer and rebases its receipt", async () => {
  const storage = journal();
  const first = open("draft-open-race", storage);
  await first.ready;
  first.stage([{ key: "notes", content: "saved draft" }]);
  await first.flush();
  first.dispose();
  const second = open("draft-open-race", storage);
  second.stage([{ key: "notes", content: "typed while opening" }]);
  await second.ready;
  assert.equal(second.changes()[0]?.content, "typed while opening");
  await second.flush();
  const third = open("draft-open-race", storage);
  await third.ready;
  assert.equal(third.changes()[0]?.content, "typed while opening");
});

test("a draft burst saves the latest content of each edited part", async () => {
  const drafts = open("draft-burst", journal());
  await drafts.ready;
  drafts.stage([{ key: "logic:1", content: "p" }]);
  drafts.stage([{ key: "logic:1", content: "print" }]);
  drafts.stage([{ key: "picture:1", content: "red" }]);
  drafts.stage([{ key: "logic:1", content: "return;" }]);
  await drafts.flush();
  assert.equal(
    (records.get("part-drafts/draft-burst/logic:1") as { content: string }).content,
    "return;",
  );
  assert.equal(
    (records.get("part-drafts/draft-burst/picture:1") as { content: string }).content,
    "red",
  );
  drafts.dispose();
});

test("a draft acknowledgement preserves an edit arriving during its write", async () => {
  const storage = journal();
  const drafts = open("draft-inflight", storage);
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "first" }]);
  const set = records.set.bind(records);
  let arrived = false;
  records.set = (key, value) => {
    if (key === "part-drafts/draft-inflight/notes" && !arrived) {
      arrived = true;
      drafts.stage([{ key: "notes", content: "latest" }]);
    }
    return set(key, value);
  };
  try {
    await drafts.flush();
    assert.equal(
      (records.get("part-drafts/draft-inflight/notes") as { content: string }).content,
      "latest",
    );
    assert.equal(storage.length, 0);
  } finally {
    records.set = set;
    drafts.dispose();
  }
});

test("a stopped session retains its draft without starting a storage write", async () => {
  let writable = true;
  const storage = journal();
  const drafts = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId: "draft-stopped",
    lifetime: "initial",
    journal: storage,
    canWrite: () => writable,
  });
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "kept pending" }]);
  writable = false;
  try {
    await assert.rejects(drafts.flush(), /another tab/);
    assert.equal(records.get("part-drafts/draft-stopped/notes"), undefined);
    assert.equal(drafts.changes()[0]?.content, "kept pending");
    assert.equal(storage.length, 1);
  } finally {
    drafts.dispose();
  }
});

test("recovery keeps the old journal until IndexedDB saves when a new journal is refused", async () => {
  const storage = journal();
  const first = open("draft-recovery-full", storage);
  await first.ready;
  first.stage([{ key: "notes", content: "recover this exact text" }]);
  first.dispose();
  storage.setItem = () => {
    throw new Error("journal full");
  };
  const recovered = open("draft-recovery-full", storage);
  try {
    await recovered.ready;
    assert.equal(recovered.changes()[0]?.content, "recover this exact text");
    assert.equal(storage.length, 1);
    await recovered.flush();
    assert.equal(storage.length, 0);
    await recovered.clear();
    const reopened = open("draft-recovery-full", storage);
    await reopened.ready;
    assert.deepEqual(reopened.changes(), []);
    reopened.dispose();
  } finally {
    recovered.dispose();
  }
});

for (const part of ["logic:1", "logic:2"])
  test(`Change number preserves another tab's pending edit at ${part}`, async (t) => {
    const projectId = `draft-move-other-${part}`;
    const { drafts, operation, save, storage } = numberChange(projectId);
    const other = open(projectId, storage, operation.before);
    t.after(() => {
      drafts.dispose();
      other.dispose();
    });
    await Promise.all([drafts.ready, other.ready]);
    const version = drafts.editVersion();
    await drafts.prepareRenumber(operation, version);
    other.stage([{ key: part, content: "other tab" }]);
    save();
    drafts.stage([{ key: operation.from, content: "late source" }]);
    if (part === operation.from) {
      await assert.rejects(drafts.flush(), /another tab/);
      assert.equal(records.has(`part-drafts/${projectId}/${operation.from}`), false);
    } else await drafts.flush();
    await assert.rejects(drafts.clear(version, operation), /another tab/);
    assert.deepEqual(other.changes(), [{ key: part, content: "other tab" }]);
    assert.deepEqual(drafts.changes(), [{ key: operation.from, content: "late source" }]);
    assert.equal(records.has(`part-drafts/${projectId}/${operation.to}`), false);
  });

test("backup of a refused move keeps an unchanged world edit", async (t) => {
  const projectId = "refused-move-world-backup";
  const base = '{"facts":{}}';
  const { drafts, storage, operation, save } = numberChange(projectId, true, {
    before: base,
    after: base,
  });
  t.after(() => drafts.dispose());
  const capture = captureDrafts(t, projectId, storage, {
    documents: { world: base },
    image: operation.before,
    history: { cursor: null, commits: [] },
  });
  await drafts.ready;
  const content = '{"facts":{"clue":"found"}}';
  drafts.stage([{ key: "world", content }]);
  await drafts.prepareRenumber(operation, drafts.editVersion());
  save();
  drafts.dispose();
  const backup = await capture();
  assert.ok(backup && backup !== "unconfirmed");
  assert.deepEqual(backup.recovery.changes, [{ key: "world", content, version: 1 }]);
});

test("committed move rebases a late world edit whose rebase journal was refused", async (t) => {
  const projectId = "committed-move-world-backup";
  const before = '{"rooms":{"1":{"title":"Home"}}}';
  const after = '{"rooms":{"2":{"title":"Home"}}}';
  const { drafts, operation, storage, save, reopen, savedHistory } = numberChange(projectId, true, {
    before,
    after,
  });
  const capture = captureDrafts(t, projectId, storage, {
    documents: { world: after },
    image: operation.after,
    history: savedHistory,
  });
  t.after(() => drafts.dispose());
  await drafts.ready;
  await drafts.prepareRenumber(operation, drafts.editVersion());
  drafts.stage([
    { key: "world", content: '{"rooms":{"1":{"title":"Home"}},"facts":{"clue":"found"}}' },
  ]);
  await drafts.flush();
  const full = t.mock.method(storage, "setItem", () => {
    throw new DOMException("Journal full", "QuotaExceededError");
  });
  save();
  drafts.dispose();
  full.mock.restore();
  const expected = '{"rooms":{"2":{"title":"Home"}},"facts":{"clue":"found"}}';
  const backup = await capture();
  assert.ok(backup && backup !== "unconfirmed");
  assert.deepEqual(backup.recovery.changes, [{ key: "world", content: expected, version: 1 }]);
  const reopened = reopen();
  t.after(() => reopened.dispose());
  await reopened.ready;
  await reopened.flush();
  assert.deepEqual(reopened.changes(), [{ key: "world", content: expected }]);
});

test("a retained recovery copy cannot duplicate the moved source after a second close", async (t) => {
  const projectId = "move-source-recovery-copy";
  const { drafts, operation, save, reopen, storage } = numberChange(projectId);
  t.after(() => drafts.dispose());
  await drafts.ready;
  drafts.stage([{ key: operation.from, content: "applied" }]);
  await drafts.prepareRenumber(operation, drafts.editVersion());
  save();
  drafts.stage([{ key: operation.from, content: "late source" }]);
  drafts.dispose();
  const remove = storage.removeItem.bind(storage);
  const original = storage.key(0)!;
  const refuse = t.mock.method(storage, "removeItem", (key: string) => {
    if (key === original) throw new Error("journal removal refused");
    remove(key);
  });
  const recovering = reopen();
  t.after(() => recovering.dispose());
  const set = records.set.bind(records);
  const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (key === `part-drafts/${projectId}/${operation.to}`) recovering.dispose();
    return set(key, value);
  });
  await recovering.ready;
  close.mock.restore();
  refuse.mock.restore();
  assert.ok(storage.getItem(original));
  const recovered = reopen();
  t.after(() => recovered.dispose());
  await recovered.ready;
  await recovered.flush();
  assert.deepEqual(recovered.changes(), [{ key: operation.to, content: "late source" }]);
});

for (const onlyMoveMarker of [false, true])
  test(`move recovery saves the source when the journal refuses ${onlyMoveMarker ? "move metadata" : "all writes"}`, async (t) => {
    const projectId = `move-source-quota-${onlyMoveMarker}`;
    const { drafts, operation, save, reopen, storage } = numberChange(projectId);
    t.after(() => drafts.dispose());
    await drafts.ready;
    drafts.stage([{ key: operation.from, content: "applied" }]);
    await drafts.prepareRenumber(operation, drafts.editVersion());
    save();
    drafts.stage([{ key: operation.from, content: "late source" }]);
    drafts.dispose();
    const set = storage.setItem.bind(storage);
    t.mock.method(storage, "setItem", (key: string, value: string) => {
      if (onlyMoveMarker && !JSON.parse(value).deletion) return set(key, value);
      throw new DOMException("Journal full", "QuotaExceededError");
    });
    const put = records.set.bind(records);
    const unavailable = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === `part-drafts/${projectId}/${operation.from}`)
        throw new DOMException("IndexedDB full", "QuotaExceededError");
      return put(key, value);
    });
    const recovered = reopen();
    t.after(() => recovered.dispose());
    await recovered.ready;
    await assert.rejects(recovered.flush(), { name: "QuotaExceededError" });
    assert.deepEqual(recovered.changes(), [{ key: operation.to, content: "late source" }]);
    unavailable.mock.restore();
    await recovered.flush();
    recovered.dispose();
    const reopened = reopen();
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), [{ key: operation.to, content: "late source" }]);
  });

test("a refused journal rewrite after acknowledgment still flushes the newer edit", async (t) => {
  const projectId = "persist-child-full";
  const storage = journal();
  const drafts = open(projectId, storage);
  t.after(() => drafts.dispose());
  await drafts.ready;
  drafts.stage([{ key: "notes", content: "first" }]);
  const set = records.set.bind(records);
  let arrived = false;
  t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
    if (!arrived && key === `part-drafts/${projectId}/notes`) {
      arrived = true;
      drafts.stage([{ key: "notes", content: "second" }]);
      t.mock.method(storage, "setItem", () => {
        throw new DOMException("Journal full", "QuotaExceededError");
      });
    }
    return set(key, value);
  });
  await drafts.flush();
  drafts.dispose();
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.changes(), [{ key: "notes", content: "second" }]);
});

for (const stored of [false, true])
  test(`a transferred edit stays retired after a close with a ${stored ? "stored" : "journal-only"} source`, async (t) => {
    const projectId = `source-before-fork-${stored}`;
    const storage = journal();
    const source = open(projectId, storage);
    t.after(() => source.dispose());
    await source.ready;
    if (stored) {
      source.stage([{ key: "notes", content: "earlier" }]);
      await source.flush();
    }
    source.stage([{ key: "notes", content: "carry this" }]);
    const remix = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId: `destination-after-fork-${stored}`,
      lifetime: "initial",
      journal: storage,
      transferFrom: source,
    });
    t.after(() => remix.dispose());
    await remix.ready;
    const original = storage.key(0)!;
    const put = records.set.bind(records);
    const close = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === `part-drafts/${projectId}`) source.dispose();
      return put(key, value);
    });
    await remix.flush();
    close.mock.restore();
    assert.ok(storage.getItem(original), "close left the source journal in place");
    assert.deepEqual(remix.changes(), [{ key: "notes", content: "carry this" }]);
    remix.dispose();
    const reopened = open(projectId, storage);
    t.after(() => reopened.dispose());
    await reopened.ready;
    assert.deepEqual(reopened.changes(), []);
  });

for (const closeBeforeReady of [false, true])
  test(`a fork preserves another tab’s journaled remix draft (${closeBeforeReady ? "close before ready" : "flush"})`, async (t) => {
    const storage = journal();
    const catalogId = `catalog-before-transfer-${closeBeforeReady}`;
    const catalog = open(catalogId, storage);
    const destination = `remix-owned-draft-${closeBeforeReady}`;
    const other = open(destination, storage);
    t.after(() => {
      catalog.dispose();
      other.dispose();
    });
    await Promise.all([catalog.ready, other.ready]);
    catalog.stage([{ key: "notes", content: "catalog edit" }]);
    await catalog.flush();
    other.stage([{ key: "notes", content: "remix edit" }]);
    const remix = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId: destination,
      lifetime: "initial",
      journal: storage,
      transferFrom: catalog,
    });
    t.after(() => remix.dispose());
    if (closeBeforeReady) remix.dispose();
    await remix.ready;
    if (!closeBeforeReady) await assert.rejects(remix.flush(), /another tab/);
    assert.equal(records.has(`part-drafts/${destination}/notes`), false);
    assert.ok(records.has(`part-drafts/${catalogId}/notes`));
    remix.dispose();
    other.dispose();
    const reopened = open(destination, storage);
    t.after(() => reopened.dispose());
    await reopened.ready;
    await reopened.flush();
    assert.deepEqual(reopened.changes(), [{ key: "notes", content: "remix edit" }]);
  });

for (const state of ["saved", "saved during rebase", "discarded", "pending", "empty"] as const)
  test(`an immediate close during a fork recovers Notes when remix Notes are ${state}`, async (t) => {
    const storage = journal();
    const projectId = `early-fork-remix-${state}`;
    let image = "base";
    const savedImage = state === "saved during rebase" ? "next" : image;
    const capture = captureDrafts(t, projectId, storage, {
      image: savedImage,
      documents: {},
      history: { cursor: null, commits: [] },
    });
    const catalog = open(`early-fork-catalog-${state}`, storage, "base");
    const other = open(projectId, storage, savedImage);
    t.after(() => {
      catalog.dispose();
      other.dispose();
    });
    await Promise.all([catalog.ready, other.ready]);
    catalog.stage([{ key: "notes", content: "catalog Notes" }]);
    await catalog.flush();
    if (state !== "empty") other.stage([{ key: "notes", content: "remix Notes" }]);
    if (state.startsWith("saved")) await other.flush();
    if (state === "discarded") {
      const put = records.set.bind(records);
      const closing = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
        if (key === `part-drafts/${projectId}`) other.dispose();
        return put(key, value);
      });
      await other.clear();
      closing.mock.restore();
      assert.equal(storage.length, 1, "discard committed before journal removal");
    }
    const remix = openProjectDrafts({
      place: initialPlace,
      read: noParts,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
      transferFrom: catalog,
    });
    if (image !== savedImage) {
      image = savedImage;
      remix.rebase(gameStep("base", undefined), gameStep(image, undefined));
    }
    remix.dispose();
    await remix.ready;
    other.dispose();
    const notes = [
      {
        key: "notes",
        content: state.startsWith("saved") || state === "pending" ? "remix Notes" : "catalog Notes",
      },
    ];
    const backup = await capture();
    const reopened = open(projectId, storage, savedImage);
    t.after(() => reopened.dispose());
    await reopened.ready;
    await reopened.flush();
    assert.deepEqual(reopened.changes(), notes);
    assert.ok(backup && backup !== "unconfirmed");
    assert.deepEqual(
      backup.recovery.changes.map(({ key, content }) => ({ key, content })),
      notes,
    );
  });

for (const failure of ["image read", "journal enumeration"])
  test(`a failed fork releases its writer lock after a refused ${failure}`, async (t) => {
    const storage = journal();
    const projectId = `failed-fork-lock-${failure}`;
    captureDrafts(t, projectId, storage);
    const catalog = open(`failed-fork-source-${failure}`, storage, "base");
    t.after(() => catalog.dispose());
    await catalog.ready;
    catalog.stage([{ key: "notes", content: "catalog Notes" }]);
    const denied = () => {
      throw new DOMException("Read denied", "SecurityError");
    };
    const input = {
      place: initialPlace,
      read: noParts,
      projectId,
      lifetime: "initial",
      journal: storage,
      transferFrom: catalog,
    };
    if (failure === "image read")
      assert.throws(() => openProjectDrafts({ ...input, currentImage: denied }), /Read denied/);
    else {
      t.mock.method(storage, "key", denied, { times: 1 });
      const remix = openProjectDrafts(input);
      try {
        await assert.rejects(remix.ready, /Read denied/);
      } finally {
        remix.dispose();
      }
    }
    catalog.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual((await navigator.locks.query()).held, []);
  });

test("discarding the current remix edit also retires a fork copy left before readiness", async (t) => {
  const storage = journal();
  const projectId = "discard-remix-after-fork";
  const catalog = open("catalog-before-remix-discard", storage);
  const other = open(projectId, storage);
  t.after(() => {
    catalog.dispose();
    other.dispose();
  });
  await Promise.all([catalog.ready, other.ready]);
  other.stage([{ key: "notes", content: "current remix Notes" }]);
  catalog.stage([{ key: "notes", content: "carried Notes" }]);
  const remix = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    transferFrom: catalog,
  });
  remix.dispose();
  await remix.ready;
  await other.clear();
  other.dispose();
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  assert.deepEqual(reopened.changes(), []);
});

test("typing in the remix before readiness preserves a genuine competing journal", async (t) => {
  const storage = journal();
  const projectId = "real-remix-edit-before-ready";
  const other = open(projectId, storage);
  const catalog = open("catalog-before-remix-edit", storage);
  t.after(() => {
    catalog.dispose();
    other.dispose();
  });
  await Promise.all([catalog.ready, other.ready]);
  other.stage([{ key: "notes", content: "other remix Notes" }]);
  await other.flush();
  catalog.stage([{ key: "notes", content: "catalog Notes" }]);
  const remix = openProjectDrafts({
    place: initialPlace,
    read: noParts,
    projectId,
    lifetime: "initial",
    journal: storage,
    transferFrom: catalog,
  });
  remix.stage([{ key: "notes", content: "typed in remix" }]);
  remix.dispose();
  await remix.ready;
  other.dispose();
  const reopened = open(projectId, storage);
  t.after(() => reopened.dispose());
  await reopened.ready;
  await assert.rejects(reopened.flush(), /another tab/);
  assert.deepEqual(reopened.changes(), [{ key: "notes", content: "other remix Notes" }]);
  assert.ok(
    Array.from({ length: storage.length }, (_, i) => storage.key(i)!).some((key) =>
      storage.getItem(key)?.includes("typed in remix"),
    ),
  );
});

for (const phase of [
  "unchanged",
  "flush",
  "close",
  "recovered seed",
  "during readiness",
  "creator edit",
] as const)
  test(`a live handoff cannot replay a seed retired by the remix editor (${phase})`, async (t) => {
    const storage = journal();
    const projectId = `remix-discard-live-seed-${phase}`;
    let image = "before";
    const capture = captureDrafts(t, projectId, storage, {
      get image() {
        return image;
      },
      documents: {},
      history: { cursor: null, commits: [] },
    });
    const catalog = open(`catalog-with-live-seed-${phase}`, storage, "before");
    const other = open(projectId, storage, "before");
    t.after(() => {
      catalog.dispose();
      other.dispose();
    });
    await Promise.all([catalog.ready, other.ready]);
    catalog.stage([{ key: "notes", content: "catalog Notes" }]);
    await catalog.flush();
    const input = {
      place: initialPlace,
      read: noParts,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
    };
    let remix = openProjectDrafts({ ...input, transferFrom: catalog });
    t.after(() => remix.dispose());
    const recoveryRead = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    if (phase === "recovered seed" || phase === "during readiness") {
      remix.dispose();
      await remix.ready;
      if (phase === "during readiness") {
        // Pause the journal claim after the row snapshot. The remix editor
        // can retire that journal while this opener still sees the old manifest.
        const request = navigator.locks.request.bind(navigator.locks);
        t.mock.method(navigator.locks, "request", (name: string, ...args: unknown[]) => {
          const acquire = () => Reflect.apply(request, navigator.locks, [name, ...args]);
          if (args.length === 2 && name.startsWith(`monotio_agi.part-drafts/${projectId}/`)) {
            recoveryRead.resolve();
            return resume.promise.then(acquire);
          }
          return acquire();
        });
      }
      remix = openProjectDrafts(input);
    }
    if (phase === "during readiness") {
      await recoveryRead.promise;
      image = "after";
      remix.rebase(gameStep("before", undefined), gameStep(image, undefined));
    } else await remix.ready;
    other.stage([{ key: "notes", content: "real remix Notes" }]);
    try {
      await other.flush();
      await other.clear();
    } finally {
      resume.resolve();
    }
    await remix.ready;
    if (phase !== "unchanged" && phase !== "during readiness") {
      image = "after";
      remix.rebase(gameStep("before", undefined), gameStep(image, undefined));
    }
    if (phase === "creator edit") remix.stage([{ key: "notes", content: "new remix Notes" }]);
    if (phase === "unchanged" || phase === "flush") {
      await assert.rejects(remix.flush(), /another tab/);
      assert.deepEqual(catalog.changes(), [{ key: "notes", content: "catalog Notes" }]);
      assert.equal(records.has(`part-drafts/${projectId}/notes`), false);
    }
    const liveBackup = await capture();
    remix.dispose();
    other.dispose();
    const expected = phase === "creator edit" ? [{ key: "notes", content: "new remix Notes" }] : [];
    for (const backup of [liveBackup, await capture()]) {
      assert.ok(backup && backup !== "unconfirmed");
      assert.deepEqual(
        backup.recovery.changes.map(({ key, content }) => ({ key, content })),
        expected,
      );
    }
    const reopened = openProjectDrafts(input);
    t.after(() => reopened.dispose());
    await reopened.ready;
    await reopened.flush();
    assert.deepEqual(reopened.changes(), expected);
  });

for (const interrupt of ["commit", "abort", "replacement after acknowledgment"])
  test(`rebase of a provisional world during its first write survives close (${interrupt})`, async (t) => {
    const storage = journal();
    const projectId = `fork-world-in-flight-${interrupt}`;
    const before = '{"rooms":{"1":{"title":"Home"}}}';
    const after = '{"rooms":{"2":{"title":"Home"}}}';
    const edit = '{"rooms":{"1":{"title":"Home"}},"facts":{"clue":"found"}}';
    const expected =
      interrupt === "replacement after acknowledgment"
        ? []
        : [{ key: "world", content: '{"rooms":{"2":{"title":"Home"}},"facts":{"clue":"found"}}' }];
    let image = "before";
    const capture = captureDrafts(t, projectId, storage, {
      image: "after",
      documents: { world: after },
      history: { cursor: null, commits: [] },
    });
    const read = (key: string) =>
      key === "world" ? (image === "before" ? before : after) : undefined;
    const catalog = open(`catalog-world-${interrupt}`, storage, image, read);
    t.after(() => catalog.dispose());
    await catalog.ready;
    catalog.stage([{ key: "world", content: edit }]);
    await catalog.flush();
    const input = {
      place: initialPlace,
      read,
      projectId,
      lifetime: "initial",
      journal: storage,
      currentImage: () => image,
    };
    const remix = openProjectDrafts({ ...input, transferFrom: catalog });
    t.after(() => remix.dispose());
    await remix.ready;
    const put = records.set.bind(records);
    const hook = t.mock.method(records, "set", (key: IDBValidKey, value: unknown) => {
      if (key === `part-drafts/${projectId}/world`) {
        if (image === "after") throw new Error("successor write refused");
        image = "after";
        remix.rebase(gameStep("before", before), gameStep(image, after));
        if (interrupt !== "replacement after acknowledgment") remix.dispose();
        if (interrupt === "abort") throw new Error("write interrupted");
      }
      return put(key, value);
    });
    if (interrupt === "abort") await assert.rejects(remix.flush(), /write interrupted/);
    else if (interrupt === "commit") await remix.flush();
    else await assert.rejects(remix.flush(), /successor write refused/);
    hook.mock.restore();
    if (interrupt === "replacement after acknowledgment") {
      // A second tab reads the committed predecessor before our Retry.
      const other = open(projectId, storage, "before", (key) =>
        key === "world" ? before : undefined,
      );
      t.after(() => other.dispose());
      await other.ready;
      other.stage([{ key: "world", content: '{"facts":{"other":true}}' }]);
      await other.flush();
      await other.clear();
      other.dispose();
      await assert.rejects(remix.flush(), /another tab/);
      remix.dispose();
    }
    const backup = await capture();
    const reopened = openProjectDrafts(input);
    t.after(() => reopened.dispose());
    await reopened.ready;
    await reopened.flush();
    assert.deepEqual(reopened.changes(), expected);
    assert.ok(backup && backup !== "unconfirmed");
    assert.deepEqual(
      backup.recovery.changes.map(({ key, content }) => ({ key, content })),
      expected,
    );
  });

test("rebase arriving while snapshotForTransfer awaits is drained and applied to transferred drafts", async (t) => {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  installWebLocksFixture();
  t.after(() => Object.defineProperty(globalThis, "navigator", navigatorDescriptor));
  const storage = journal();
  type Transfer = ReturnType<typeof openProjectDrafts>["snapshotForTransfer"];
  const { promise: transferPromise, resolve: resolveTransfer } =
    Promise.withResolvers<Awaited<ReturnType<Transfer>>>();

  const transferredWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Old", exits: [] } },
    facts: { hero: "Draft fact" },
    quests: {},
  });
  const baseWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Base", exits: [] } },
    facts: {},
    quests: {},
  });
  const currentWorld = JSON.stringify({
    rooms: { "1": { title: "Hall", description: "Updated in base", exits: [] } },
    facts: { gate: "New base fact" },
    quests: {},
  });

  const drafts = openProjectDrafts({
    place: initialPlace,
    projectId: "transfer-rebase",
    lifetime: "life-1",
    journal: storage,
    currentImage: () => "img-2",
    read: (key) => (key === "world" ? currentWorld : undefined),
    transferFrom: {
      opened: initialPlace(),
      left: new Map(),
      isReady: () => false,
      isBlocked: () => false,
      changes: () => [],
      synchronousTransferSnapshot: () => undefined,
      snapshotForTransfer: () => transferPromise,
      retire: async () => {},
      dispose: () => {},
    },
  });

  // Queue a rebase BEFORE snapshotForTransfer resolves.
  drafts.rebase(gameStep("img-1", baseWorld), gameStep("img-2", currentWorld));

  resolveTransfer({
    blocked: false,
    editVersion: 0,
    entries: [
      {
        key: "world",
        draftReceipt: "rcpt-1",
        storedReceipt: null,
        content: transferredWorld,
        baseImage: "img-1",
        renumber: undefined,
        editVersion: 0,
      },
    ],
    past: [],
    future: [],
  });

  await drafts.ready;
  const merged = JSON.parse(String(drafts.changes().find((c) => c.key === "world")?.content));
  assert.equal(merged.facts.hero, "Draft fact", "transferred user edit is preserved");
  assert.equal(
    merged.facts.gate,
    "New base fact",
    "in-flight rebase arriving during snapshotForTransfer is applied to transferred world draft",
  );
  drafts.dispose();
});
