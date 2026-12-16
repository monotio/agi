import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { readProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { loadAuthoredGame, serializeWrite } from "../src/project/gameStorage.ts";
import {
  decodeProjectSaveJournal,
  observeProjectSaveJournals,
} from "../src/project/projectSaveJournal.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { waitUntil } from "./async.ts";
import {
  installProjectLifecycleStorage,
  openLifecycleProject,
  storeLifecycleProject,
  submitLifecycleLogic,
} from "./projectLifecycleFixture.ts";

const { records, storage } = installProjectLifecycleStorage();
const initial = "return;";
const source = (message: string) => `print("${message}"); return;`;

async function savedSource(projectId: ProjectId) {
  const stored = await loadAuthoredGame(projectId);
  assert.ok(stored);
  return readProjectWorkspace(stored.workspace)["logic:0"];
}

const action = fc.constantFrom("edit", "save", "fail-and-retry", "switch", "close");
const sequences = fc.array(action, { minLength: 2, maxLength: 12 });

test("edits, failed saves, retries and reopening keep each project's own saved LOGIC", async () => {
  let scenario = 0;
  await fc.assert(
    fc.asyncProperty(sequences, async (actions) => {
      const currentScenario = ++scenario;
      const slots = await Promise.all(
        ["garden", "library"].map(async (name) => ({
          id: await storeLifecycleProject(`${name}-${currentScenario}`),
          accepted: initial,
          saved: initial,
        })),
      );
      let slot = slots[0]!;
      let owner = await openLifecycleProject(slot.id);
      const set = records.set.bind(records);
      let edit = 0;
      try {
        for (const command of ["fail-and-retry", ...actions]) {
          switch (command) {
            case "edit":
            case "fail-and-retry": {
              // Every failure case tries a fresh commit even after consecutive saves.
              const next = source(`Message ${++edit}`);
              assert.equal((await submitLifecycleLogic(owner, next)).status, "committed");
              slot.accepted = next;
              if (command === "edit") break;
              records.set = (key, value) => {
                if (key === slot.id) throw new DOMException("Test disk full", "QuotaExceededError");
                return set(key, value);
              };
              try {
                await assert.rejects(owner.flush(), /retry/i);
                assert.equal(owner.saveStatus().state, "failed");
                assert.equal(await savedSource(slot.id), slot.saved);
                assert.equal(owner.workingSnapshot().read("logic:0")?.content, next);
              } finally {
                records.set = set;
              }
              await owner.flush();
              assert.equal(owner.saveStatus().state, "saved");
              slot.saved = slot.accepted;
              break;
            }
            case "save":
              await owner.flush();
              slot.saved = slot.accepted;
              break;
            case "switch":
            case "close":
              owner.dispose();
              // Reopening first replays the accepted capture for its own project.
              slot.saved = slot.accepted;
              if (command === "switch") slot = slots.find((other) => other !== slot)!;
              owner = await openLifecycleProject(slot.id);
              break;
          }
          assert.equal(owner.workingSnapshot().read("logic:0")?.content, slot.accepted);
          for (const { id, saved } of slots) assert.equal(await savedSource(id), saved);
        }
      } finally {
        owner.dispose();
      }
    }),
    { seed: 132, numRuns: 20, path: process.env["FC_PATH"] ?? "" },
  );
});

test("closing before a queued save can write preserves its accepted LOGIC for reopening", async () => {
  const id = await storeLifecycleProject("close-before-write");
  const owner = await openLifecycleProject(id);
  const captured = source("Keep this edit");
  const blocked = Promise.withResolvers<void>();
  const permission = Promise.withResolvers<void>();
  let flush: Promise<void> | undefined;
  let lock: Promise<void> | undefined;
  try {
    assert.equal((await submitLifecycleLogic(owner, captured)).status, "committed");
    lock = serializeWrite(id, async () => {
      blocked.resolve();
      await permission.promise;
    });
    await blocked.promise;
    flush = owner.flush();
    void flush.catch(() => {});
    await waitUntil(
      () =>
        observeProjectSaveJournals(storage, id).some(({ raw }) =>
          decodeProjectSaveJournal(raw).some((entry) => entry.attempted),
        ),
      "the save handed its write to the blocked project queue",
    );
    owner.dispose();
    assert.equal(observeProjectSaveJournals(storage, id).length, 1);
  } finally {
    owner.dispose();
    permission.resolve();
    await lock;
    await flush?.catch(() => {});
  }
  assert.equal(await savedSource(id), captured);
  assert.deepEqual(observeProjectSaveJournals(storage, id), []);
});

for (const replacement of ["another project", "the same project"] as const) {
  test(`an admission that finishes after opening ${replacement} cannot publish or save its edit`, async () => {
    const id = await storeLifecycleProject("retired-admission");
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = await openLifecycleProject(id, async () => {
      entered.resolve();
      await release.promise;
    });
    const admission = submitLifecycleLogic(first, source("Retired"));
    let next: ProjectSession | undefined;
    try {
      await entered.promise;
      if (replacement === "another project") first.dispose();
      next = await openLifecycleProject(
        replacement === "another project" ? await storeLifecycleProject("new-owner") : id,
      );
      assert.equal(first.closed, true);
      release.resolve();
      await assert.rejects(admission, /superseded/i);
      await next.flush();
      assert.equal(next.workingSnapshot().read("logic:0")?.content, initial);
      assert.equal(await savedSource(id), initial);
    } finally {
      release.resolve();
      await admission.catch(() => {});
      first.dispose();
      next?.dispose();
    }
  });
}
