import type * as ProjectSaveJournalModule from "../src/project/projectSaveJournal.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitUntil } from "./async.ts";
import { testProjectId } from "./identity.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { newSavedGame, openSavedGame, storedGame } from "./savedGameSession.ts";
import {
  commitProject,
  loadAuthoredGame,
  type ProjectCommitRequest,
} from "../src/project/gameStorage.ts";
import {
  observeProjectSaveJournals,
  projectSaveJournalKey,
  readProjectSaveRecoveries,
  resumeProjectSaveJournals,
  retireProjectSaveJournals,
  writeProjectSaveJournal,
} from "../src/project/projectSaveJournal.ts";

const records = installIndexedDbFixture();
installWebLocksFixture();
const values = new Map<string, string>();
const cache = {
  get length() {
    return values.size;
  },
  key: (index: number) => [...values.keys()][index] ?? null,
  getItem: (key: string) => values.get(key) ?? null,
  setItem: (key: string, value: string) => {
    values.set(key, value);
  },
  removeItem: (key: string) => {
    values.delete(key);
  },
} as Storage;
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: cache });

function request(name: string): ProjectCommitRequest {
  return {
    projectId: testProjectId(name),
    commitId: "first",
    workspaceId: "editor",
    buildId: "a".repeat(64),
    expected: null,
    documents: [{ key: "sound:1", version: 1 }],
    data: { title: "Sound", files: { "VOL.0": Uint8Array.of(1, 2, 3) }, words: [] },
  };
}

test("a change is saved at once when the browser has no room for its recovery copy", async (t) => {
  const projectId = await newSavedGame("No room for a copy");
  const page = await openSavedGame(t, projectId);
  await page.ready;
  const noRoom = () => {
    throw new Error("Storage is full");
  };
  t.mock.method(cache, "setItem", noRoom);
  // Only what the next frame starts can run: the save that waits for a pause never comes.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settled = () => ["saved", "failed"].includes(page.saveStatus().state);
  const change = async (content: string) => {
    await page.update([{ key: "notes", content }]);
    for (let frame = 0; frame < 20; frame++) {
      t.mock.timers.tick(1);
      await new Promise((resolve) => setImmediate(resolve));
    }
    await waitUntil(settled, `the save of "${content}" never started`);
  };
  await change("Saved at once");
  assert.equal(page.saveStatus().state, "saved");

  // A save that is refused as well waits for Retry, and no frame starts it again.
  const put = t.mock.method(records, "set", noRoom);
  await change("Refused");
  assert.equal(page.saveStatus().state, "failed");
  assert.equal(put.mock.callCount(), 1);
  put.mock.restore();
  page.dispose();
  const { data } = await storedGame(projectId);
  assert.match(JSON.stringify(data.workspace), /Saved at once/);
});

test("an interrupted receipt and its newer capture replay once in order with exact bytes", async () => {
  const first = request("journal-interrupted");
  const next = {
    ...first,
    commitId: "next",
    data: { ...first.data, title: "Redo", files: { "VOL.0": Uint8Array.of(4, 5, 6) } },
  };
  const key = projectSaveJournalKey(first.projectId, "run");
  writeProjectSaveJournal(cache, key, [
    { request: first, attempted: true },
    { request: next, attempted: false },
  ]);
  await resumeProjectSaveJournals(cache, first.projectId, async (input) => {
    await commitProject(input);
    throw new Error("Page closed before receipt");
  });
  const saved = await loadAuthoredGame(first.projectId);
  assert.equal(saved!.generation, 2);
  assert.equal(saved!.title, "Redo");
  assert.deepEqual(saved!.files["VOL.0"], Uint8Array.of(4, 5, 6));
  assert.equal(cache.getItem(key), null);
  assert.equal((await loadAuthoredGame(first.projectId))!.generation, 2);
});

test("a stale journal preserves its work and opens the newer project without overwriting it", async () => {
  const first = request("journal-concurrent");
  const saved = (await commitProject(first)).receipt.saved;
  await commitProject({
    ...first,
    commitId: "other-tab",
    expected: saved,
    data: { ...first.data, title: "Other tab" },
  });
  const key = projectSaveJournalKey(first.projectId, "stale-run");
  writeProjectSaveJournal(cache, key, [
    { request: { ...first, commitId: "unsaved", expected: saved }, attempted: true },
  ]);
  const raw = cache.getItem(key);
  assert.equal((await loadAuthoredGame(first.projectId))!.title, "Other tab");
  assert.equal(cache.getItem(key), raw);
});

test("an unknown journal version leaves the saved game readable and its bytes unchanged", async () => {
  const input = request("journal-future");
  await commitProject(input);
  const key = projectSaveJournalKey(input.projectId, "future");
  const raw = '{"version":999,"entries":[]}';
  cache.setItem(key, raw);
  assert.equal((await loadAuthoredGame(input.projectId))!.title, input.data.title);
  assert.equal(readProjectSaveRecoveries(cache, input.projectId)[0]?.raw, raw);
  assert.equal(cache.getItem(key), raw);
});

test("an exact journal retry preserves negative zero in commit metadata", async () => {
  const input = request("journal-numeric-metadata");
  const original = { ...input, data: { ...input.data, authoringState: { value: -0 } } };
  await commitProject(original);
  const key = projectSaveJournalKey(input.projectId, "numeric");
  writeProjectSaveJournal(cache, key, [{ request: original, attempted: true }]);
  const saved = await loadAuthoredGame(input.projectId);
  assert.ok(Object.is(saved!.authoringState!["value"], -0));
  assert.equal(cache.getItem(key), null);
});

test("an exact journal retry preserves sparse metadata arrays", async () => {
  const input = request("journal-sparse-metadata");
  const original = { ...input, data: { ...input.data, authoringState: { values: Array(1) } } };
  await commitProject(original);
  const key = projectSaveJournalKey(input.projectId, "sparse");
  writeProjectSaveJournal(cache, key, [{ request: original, attempted: true }]);
  assert.equal((await loadAuthoredGame(input.projectId))!.generation, 1);
  assert.equal(cache.getItem(key), null);
});

test("unsupported commit metadata cannot become valid through journal serialization", () => {
  const input = request("journal-invalid-metadata");
  const key = projectSaveJournalKey(input.projectId, "invalid");
  const original = cache.getItem(key);
  for (const value of [NaN, Infinity, new Date(0), new Map(), () => {}]) {
    assert.throws(() =>
      writeProjectSaveJournal(cache, key, [
        {
          request: { ...input, data: { ...input.data, authoringState: { value } } },
          attempted: false,
        },
      ]),
    );
    assert.equal(cache.getItem(key), original);
  }
});

test("recovery acknowledges only its exact entry when a writer appends during the await", async () => {
  const first = request("journal-append");
  const next = { ...first, commitId: "newest" };
  const key = projectSaveJournalKey(first.projectId, "writer");
  writeProjectSaveJournal(cache, key, [{ request: first, attempted: true }]);
  await resumeProjectSaveJournals(cache, first.projectId, async (input) => {
    const result = await commitProject(input);
    writeProjectSaveJournal(cache, key, [
      { request: first, attempted: true },
      { request: next, attempted: false },
    ]);
    return result;
  });
  // The next recovery uses the acknowledged predecessor's receipt.
  assert.equal((await loadAuthoredGame(first.projectId))!.generation, 2);
});

test("conflict restoration preserves an entry appended while recovery awaits", async () => {
  const first = request("journal-conflict-append");
  const next = { ...first, commitId: "newest" };
  const key = projectSaveJournalKey(first.projectId, "writer");
  writeProjectSaveJournal(cache, key, [{ request: first, attempted: false }]);
  await resumeProjectSaveJournals(cache, first.projectId, async () => {
    writeProjectSaveJournal(cache, key, [
      { request: first, attempted: true },
      { request: next, attempted: false },
    ]);
    throw Object.assign(new Error("conflict"), { name: "ConcurrencyConflictError" });
  });
  const raw = cache.getItem(key)!;
  assert.match(raw, /newest/);
  assert.equal(raw.includes("true"), false);
});

test("a terminal recovery conflict is surfaced once with its original bytes", async () => {
  const input = request("journal-terminal");
  const key = projectSaveJournalKey(input.projectId, "retired");
  writeProjectSaveJournal(cache, key, [{ request: input, attempted: false }]);
  const raw = cache.getItem(key);
  let attempts = 0;
  const conflict = async () => {
    attempts++;
    throw Object.assign(new Error("Project changed"), { name: "ConcurrencyConflictError" });
  };
  await resumeProjectSaveJournals(cache, input.projectId, conflict);
  await resumeProjectSaveJournals(cache, input.projectId, conflict);
  assert.equal(attempts, 1);
  assert.equal(cache.getItem(key), raw);
});

test("a recovery marker failure still opens the project and exposes retained edits", async () => {
  const input = request("journal-marker-quota");
  const key = projectSaveJournalKey(input.projectId, "ended");
  writeProjectSaveJournal(cache, key, [{ request: input, attempted: false }]);
  const raw = cache.getItem(key);
  const setItem = cache.setItem;
  cache.setItem = (key, value) => {
    if (key.startsWith("monotio_agi.project-recovery.")) throw new Error("Recovery marker quota");
    setItem(key, value);
  };
  try {
    await resumeProjectSaveJournals(cache, input.projectId, async () => {
      throw Object.assign(new Error("Project changed"), { name: "ConcurrencyConflictError" });
    });
    const { readProjectSaveRecoveries } = await import("../src/project/projectSaveJournal.ts");
    assert.equal(readProjectSaveRecoveries(cache, input.projectId)[0]?.raw, raw);
    assert.equal(cache.getItem(key), raw);
  } finally {
    cache.setItem = setItem;
  }
});

test("discard removes only the observed recovery bytes and removal clears both journal namespaces", async () => {
  const { discardProjectSaveRecoveries, markProjectSaveRecovery } =
    await import("../src/project/projectSaveJournal.ts");
  const values = new Map<string, string>();
  const storage = {
    clear: () => values.clear(),
    get length() {
      return values.size;
    },
    key: (i: number) => [...values.keys()][i] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } as Storage;
  const project = "discard-recovery" as never;
  const key = projectSaveJournalKey(project, "owner");
  const marker = key.replace("project-writes.", "project-recovery.");
  values.set(key, "newer");
  markProjectSaveRecovery(storage, key, "Earlier conflict");
  discardProjectSaveRecoveries(storage, project, [{ key, raw: "older" }]);
  assert.equal(values.get(key), "newer");
  discardProjectSaveRecoveries(storage, project, [{ key, raw: "newer" }]);
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(marker), null);
  assert.equal(storage.getItem(`monotio_agi.project-write-retired.key.${key}`), null);
  const input = request("discard-recovery");
  const { saved } = (await commitProject(input)).receipt;
  writeProjectSaveJournal(storage, key, [
    { request: { ...input, expected: saved }, attempted: false },
  ]);
  markProjectSaveRecovery(storage, key, "Pending recovery");
  values.set(projectSaveJournalKey("other" as never, "owner"), "other");
  await retireProjectSaveJournals(
    storage,
    project,
    saved.lifetime,
    observeProjectSaveJournals(storage, project),
  );
  assert.equal(storage.getItem(key), null);
  assert.equal(storage.getItem(marker), null);
  assert.equal(values.size, 1);
});

test("removal clears observed journal bytes without writing retirement markers", async () => {
  const input = request("journal-removal-quota");
  const { saved } = (await commitProject(input)).receipt;
  const key = projectSaveJournalKey(input.projectId, "owner");
  writeProjectSaveJournal(cache, key, [
    { request: { ...input, expected: saved }, attempted: false },
  ]);
  const setItem = cache.setItem;
  cache.setItem = () => {
    throw new Error("Storage write refused");
  };
  try {
    await retireProjectSaveJournals(
      cache,
      input.projectId,
      saved.lifetime,
      observeProjectSaveJournals(cache, input.projectId),
    );
    assert.equal(cache.getItem(key), null);
  } finally {
    cache.setItem = setItem;
  }
});

test("recovery removes an ended lifetime's journal even when no retirement marker was stored", async () => {
  const input = request("journal-ended-without-marker");
  const key = projectSaveJournalKey(input.projectId, "owner");
  writeProjectSaveJournal(cache, key, [{ request: input, attempted: false }]);
  await resumeProjectSaveJournals(cache, input.projectId, async () => {
    throw Object.assign(new Error("Project lifetime ended"), { name: "ProjectDeletedError" });
  });
  assert.equal(cache.getItem(key), null);
});

test("removal retires only the exact project namespace, including dotted IDs", async () => {
  const parent = request("journal-project");
  const child = request("journal-project.child");
  const parentKey = projectSaveJournalKey(parent.projectId, "owner");
  const childKey = projectSaveJournalKey(child.projectId, "owner");
  const { saved } = (await commitProject(parent)).receipt;
  writeProjectSaveJournal(cache, parentKey, [
    { request: { ...parent, expected: saved }, attempted: false },
  ]);
  writeProjectSaveJournal(cache, childKey, [{ request: child, attempted: false }]);
  const childRaw = cache.getItem(childKey);
  await retireProjectSaveJournals(
    cache,
    parent.projectId,
    saved.lifetime,
    observeProjectSaveJournals(cache, parent.projectId),
  );
  assert.equal(cache.getItem(parentKey), null);
  assert.equal(cache.getItem(childKey), childRaw);
  let writes = 0;
  await resumeProjectSaveJournals(cache, parent.projectId, async (request) => {
    writes++;
    return commitProject(request);
  });
  assert.equal(writes, 0);
  writeProjectSaveJournal(cache, childKey, [{ request: child, attempted: false }]);
  assert.equal(cache.getItem(childKey), childRaw);
});

test("journal ownership is ready only inside the acquired lock callback", async () => {
  const { claimProjectSaveJournal } = await import("../src/project/projectSaveJournal.ts");
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator")!;
  let acquire!: () => Promise<void>;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request(_key: string, callback: () => Promise<void>) {
          return new Promise<void>((resolve) => {
            acquire = async () => {
              await callback();
              resolve();
            };
          });
        },
      },
    },
  });
  const owner = claimProjectSaveJournal("readiness");
  try {
    let ready = false;
    void owner.ready.then((held) => {
      ready = held;
    });
    await Promise.resolve();
    assert.equal(ready, false);
    const held = acquire();
    assert.equal(await owner.ready, true);
    owner.release();
    await held;
  } finally {
    owner.release();
    Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
  }
});

test("deletion acknowledgement preserves an unobserved successor entry", async () => {
  const first = request("journal-deleted-successor");
  const successor = {
    ...first,
    commitId: "successor",
    data: { ...first.data, title: "Unobserved" },
  };
  const key = projectSaveJournalKey(first.projectId, "owner");
  writeProjectSaveJournal(cache, key, [{ request: first, attempted: false }]);
  await resumeProjectSaveJournals(cache, first.projectId, async () => {
    writeProjectSaveJournal(cache, key, [
      { request: first, attempted: true },
      { request: successor, attempted: false },
    ]);
    throw Object.assign(new Error("Lifetime ended"), { name: "ProjectDeletedError" });
  });
  const remaining = cache.getItem(key)!;
  assert.match(remaining, /Unobserved/);
  const { decodeJournalValue } = await import("../src/project/projectJournalCapture.ts");
  assert.deepEqual(decodeJournalValue(JSON.parse(remaining).entries), [
    { request: successor, attempted: false },
  ]);
});

test("a rebuild refusal opens the last save and keeps edits without retrying", async () => {
  const input = request("journal-unrecoverable");
  await commitProject(input);
  const key = projectSaveJournalKey(input.projectId, "ended");
  writeProjectSaveJournal(cache, key, [
    {
      request: { ...input, commitId: "unsaved", data: { ...input.data, title: "Unsaved title" } },
      attempted: false,
    },
  ]);
  const raw = cache.getItem(key);
  let attempts = 0;
  const fail = async () => {
    attempts++;
    throw Object.assign(new Error("Injected rebuild refusal"), {
      name: "ProjectJournalRefusalError",
    });
  };
  await resumeProjectSaveJournals(cache, input.projectId, fail);
  assert.equal((await loadAuthoredGame(input.projectId))!.title, input.data.title);
  // Another page has a fresh module and must also honor the durable marker.
  const path = "../src/project/projectSaveJournal.ts?unrecoverable-second-tab";
  const secondTab = (await import(path)) as typeof ProjectSaveJournalModule;
  await secondTab.resumeProjectSaveJournals(cache, input.projectId, fail);
  assert.equal((await loadAuthoredGame(input.projectId))!.title, input.data.title);
  assert.equal(attempts, 1);
  assert.equal(cache.getItem(key), raw);
  assert.equal(readProjectSaveRecoveries(cache, input.projectId)[0]?.raw, raw);
});

test("a rebuild refusal retains an appended successor and is not retried", async () => {
  const first = request("journal-unrecoverable-append");
  await commitProject(first);
  const next = { ...first, commitId: "successor", data: { ...first.data, title: "New work" } };
  const key = projectSaveJournalKey(first.projectId, "writer");
  writeProjectSaveJournal(cache, key, [{ request: first, attempted: false }]);
  let attempts = 0;
  const fail = async () => {
    attempts++;
    writeProjectSaveJournal(cache, key, [
      { request: first, attempted: true },
      { request: next, attempted: false },
    ]);
    throw Object.assign(new Error("Rebuild refused with a newer capture waiting"), {
      name: "ProjectJournalRefusalError",
    });
  };
  await resumeProjectSaveJournals(cache, first.projectId, fail);
  const raw = cache.getItem(key)!;
  const module = "../src/project/projectSaveJournal.ts?failed-append-second-tab";
  const other = (await import(module)) as typeof ProjectSaveJournalModule;
  await other.resumeProjectSaveJournals(cache, first.projectId, fail);
  assert.equal(attempts, 1);
  assert.equal(readProjectSaveRecoveries(cache, first.projectId)[0]?.raw, raw);
  assert.match(raw, /New work/);
  assert.equal((await loadAuthoredGame(first.projectId))!.title, first.data.title);
});

for (const failure of [
  new DOMException("Storage is full", "QuotaExceededError"),
  new DOMException("Storage aborted", "AbortError"),
  new DOMException("Storage is unavailable", "InvalidStateError"),
  new TypeError("Failed to fetch dynamically imported module"),
  new Error("Unclassified failure"),
]) {
  test(`${failure.name}: opening retries pending edits after a temporary recovery failure`, async () => {
    const input = request(`journal-retry-${failure.name}`);
    const saved = (await commitProject(input)).receipt.saved;
    const pending = {
      ...input,
      expected: saved,
      commitId: "pending",
      data: { ...input.data, title: "Recovered" },
    };
    const key = projectSaveJournalKey(input.projectId, "retry");
    writeProjectSaveJournal(cache, key, [{ request: pending, attempted: false }]);
    const raw = cache.getItem(key);
    let attempts = 0;
    await resumeProjectSaveJournals(cache, input.projectId, async () => {
      attempts++;
      throw failure;
    });
    assert.equal(cache.getItem(key), raw);
    assert.deepEqual(readProjectSaveRecoveries(cache, input.projectId), []);
    // A fresh page must retry rather than honor a lasting failure marker.
    const path = `../src/project/projectSaveJournal.ts?retry-${failure.name}-${attempts}`;
    const reopened = (await import(path)) as typeof ProjectSaveJournalModule;
    await reopened.resumeProjectSaveJournals(cache, input.projectId, async (request) => {
      attempts++;
      return commitProject(request);
    });
    assert.equal(attempts, 2);
    assert.equal((await loadAuthoredGame(input.projectId))!.title, "Recovered");
    assert.equal(cache.getItem(key), null);
  });
}

test("an unsupported commit receipt keeps the last save readable and marks its pending edits", async () => {
  const input = request("journal-future-receipt");
  await commitProject(input);
  const receiptKey = `commit/${input.projectId}/${input.commitId}`;
  records.set(receiptKey, { ...(records.get(receiptKey) as object), version: 999 });
  const key = projectSaveJournalKey(input.projectId, "future-receipt");
  writeProjectSaveJournal(cache, key, [{ request: input, attempted: true }]);
  const raw = cache.getItem(key);
  assert.equal((await loadAuthoredGame(input.projectId))!.title, input.data.title);
  assert.equal(readProjectSaveRecoveries(cache, input.projectId)[0]?.raw, raw);
  assert.equal(cache.getItem(key), raw);
});

test("readProjectSaveRecoveries and discardProjectSaveRecoveries never expose or delete a newer journal after marking", async () => {
  const { markProjectSaveRecovery, discardProjectSaveRecoveries } =
    await import("../src/project/projectSaveJournal.ts");
  const project = testProjectId("journal-recovery-toctou");
  const key = projectSaveJournalKey(project, "owner");
  const backing = new Map<string, string>();
  const oldRaw = JSON.stringify({
    version: 1,
    entries: [{ request: request("old"), attempted: false }],
  });
  const newerRaw = JSON.stringify({
    version: 1,
    entries: [{ request: request("newer"), attempted: false }],
  });
  backing.set(key, oldRaw);
  let mutateOnFirstJournalRead = false;
  const racingStorage = {
    clear: () => backing.clear(),
    get length() {
      return backing.size;
    },
    key: (index: number) => [...backing.keys()][index] ?? null,
    getItem(readKey: string) {
      const value = backing.get(readKey) ?? null;
      if (mutateOnFirstJournalRead && readKey === key) {
        mutateOnFirstJournalRead = false;
        backing.set(key, newerRaw);
      }
      return value;
    },
    setItem: (writeKey: string, value: string) => {
      backing.set(writeKey, value);
    },
    removeItem: (removeKey: string) => {
      backing.delete(removeKey);
    },
  } as Storage;

  markProjectSaveRecovery(racingStorage, key, "Earlier conflict");
  // Simulate another tab updating `key` to `newerRaw` right after the marker-hash read.
  mutateOnFirstJournalRead = true;
  const observed = readProjectSaveRecoveries(racingStorage, project);
  assert.equal(
    observed.some((entry) => entry.raw === newerRaw),
    false,
    "readProjectSaveRecoveries must never return a newer journal updated after marking",
  );
  // Now `key` holds `newerRaw` while the old marker still hashes `oldRaw`.
  assert.equal(backing.get(key), newerRaw);
  assert.deepEqual(readProjectSaveRecoveries(racingStorage, project), []);
  discardProjectSaveRecoveries(racingStorage, project, [
    { key, raw: oldRaw },
    { key, raw: newerRaw },
  ]);
  assert.equal(
    backing.get(key),
    newerRaw,
    "discardProjectSaveRecoveries must never delete a newer journal whose hash mismatches the recovery marker",
  );
  // An unmarked journal must also never be deleted by discardProjectSaveRecoveries.
  backing.delete(key.replace("project-writes.", "project-recovery."));
  discardProjectSaveRecoveries(racingStorage, project, [{ key, raw: newerRaw }]);
  assert.equal(
    backing.get(key),
    newerRaw,
    "discardProjectSaveRecoveries must never delete an unmarked live journal",
  );
});

test("readProjectSaveRecoveries and discardProjectSaveRecoveries find source-keyed journals targeting a forked remix", async () => {
  const { discardProjectSaveRecoveries, markProjectSaveRecovery } =
    await import("../src/project/projectSaveJournal.ts");
  const data = new Map<string, string>();
  const storage = {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (key: string) => data.get(key) ?? null,
    key: (index: number) => [...data.keys()][index] ?? null,
    removeItem: (key: string) => {
      data.delete(key);
    },
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
  } as Storage;
  const catalogSource = testProjectId("catalog-adventure-department");
  const forkedRemix = testProjectId("remix-123");
  const journalKey = projectSaveJournalKey(catalogSource, "tab1");
  writeProjectSaveJournal(storage, journalKey, [
    {
      attempted: true,
      request: {
        projectId: forkedRemix,
        commitId: "edit-1",
        workspaceId: "editor",
        buildId: "a".repeat(64),
        expected: null,
        documents: [{ key: "logic:1", version: 1 }],
        data: {
          title: "Adventure Department",
          files: { "VOL.0": Uint8Array.of(1, 2, 3) },
          words: [],
        },
      },
    },
  ]);
  const raw = storage.getItem(journalKey)!;
  markProjectSaveRecovery(storage, journalKey, "Another tab edited this project.");

  const recoveries = readProjectSaveRecoveries(storage, forkedRemix);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]!.key, journalKey);

  discardProjectSaveRecoveries(storage, forkedRemix, [{ key: journalKey, raw }]);
  assert.equal(readProjectSaveRecoveries(storage, forkedRemix).length, 0);
  assert.equal(storage.getItem(journalKey), null);
});
