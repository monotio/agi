/**
 * The host-side commit ledger: a batch storage refuses stays listed as
 * unsaved until a resend of that exact batch commits — the worker's backoff
 * keeps reposting it, so the test drives the same batch again and watches
 * the ledger clear. A game switch drops the ledger: the old worker's
 * resends are gone with it.
 */
import { stampBoot } from "../../src/agent/history.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { useHistoryController } from "../src/history/useHistoryController.ts";
import type { BootedGame } from "../src/project/gameTypes.ts";
import type { HistoryBatch, HistoryBoot } from "../../src/agent/history.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { testProjectId, testRevision } from "./identity.ts";
import { bindProgressTarget, resolveProgressTarget } from "../src/project/progressBinding.ts";
import { installedProgressTarget, type ProgressTarget } from "../src/project/progressTarget.ts";
import {
  clearCachedGame,
  readHistoryLifetime,
  saveAuthoredGame,
  saveAuthoredGameWithLifetime,
  loadAuthoredGameWithHistoryLifetime,
} from "../src/project/gameStorage.ts";
import {
  clearStagedOriginal,
  commitStagedOriginal,
  resolveStagedSwap,
  saveHistoryBookmark,
  stageRetainedOriginal,
} from "../src/history/historyStorage.ts";

const records = installIndexedDbFixture();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
});

const BOOT: HistoryBoot = stampBoot({
  files: { "VOL.0": "eA==" },
  dictionary: [],
  authorRooms: false,
  rng: 7,
  soundDevice: 1,
  resourceSet: "rev-1",
  requestSerial: 0,
});

function game(id: string): BootedGame {
  return {
    installed: false,
    title: "",
    revision: testRevision("game"),
    files: {},
    words: [],
    projectId: testProjectId(id),
  };
}

/** The bound target the boot evidence proves — what a real booted game carries. */
function targetOf(game: BootedGame): ProgressTarget {
  const target = resolveProgressTarget(game);
  assert.ok(target !== null);
  return target;
}

/** A saved project body plus the boot evidence: the captured epoch and the bound target. */
async function savedGame(id: string): Promise<BootedGame> {
  const projectId = testProjectId(id);
  assert.equal(
    await saveAuthoredGame(projectId, {
      title: id,
      provider: "stub",
      model: "stub",
      files: { "VOL.0": Uint8Array.of(1) },
      words: [],
    }),
    true,
  );
  const booted = { ...game(id), historyLifetime: await readHistoryLifetime(projectId) };
  bindProgressTarget(booted);
  return booted;
}

test("a refused commit stays unsaved until a resend commits it", async () => {
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  // Read through a function — assert.* narrows the property permanently.
  const unsaved = () => state.historyUnsaved;
  let booted = await savedGame("hc-a");
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });

  // A batch whose segment never opened is refused — and stays listed.
  const orphan: HistoryBatch = {
    segment: "sX.9",
    batch: 2,
    seqStart: 0,
    seqEnd: 1,
    events: [{ seq: 0, tick: 1, cycle: 1, cause: { kind: "key", code: 65 } }],
    marks: [],
    sync: [],
  };
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: orphan }), false);
  assert.equal(state.historyPending, 0, "pending counts in-flight work, not the ledger");
  assert.equal(unsaved()?.batches, 1);
  assert.ok(Number.isFinite(unsaved()!.since));

  // The worker's resend still cannot land — the ledger holds one entry, not two.
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: orphan }), false);
  assert.equal(unsaved()?.batches, 1);

  // Recovery without reloading the worker: the resend finally delivers the
  // boot batch, then the orphaned resend commits and the ledger clears.
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: { ...orphan, batch: 1, events: [], boot: BOOT },
    }),
    true,
  );
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: orphan }), true);
  assert.ok(unsaved() === null, "the ledger cleared once its batches committed");

  // Two refusals under game A — never-opened segments — then the game
  // switches: the ledger the old session left behind is gone with its worker.
  assert.equal(
    await controller.handleHistoryBatch({ epoch: 0, batch: { ...orphan, segment: "sX.10" } }),
    false,
  );
  assert.equal(
    await controller.handleHistoryBatch({ epoch: 0, batch: { ...orphan, segment: "sX.11" } }),
    false,
  );
  assert.equal(unsaved()?.batches, 2);
  booted = await savedGame("hc-b");
  assert.equal(
    await controller.handleHistoryBatch({ epoch: 0, batch: { ...orphan, segment: "sY.1" } }),
    false,
  );
  assert.equal(
    unsaved()?.batches,
    1,
    "the new session's own refusal is counted — the old ledger is gone",
  );
});

test("a mid-session storage-key change migrates the tape instead of orphaning it", async () => {
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  let booted = await savedGame("hc-catalog");
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });

  // The session's stream commits under the catalog game's key.
  const b = (n: number, extra: Partial<HistoryBatch> = {}): HistoryBatch => ({
    segment: "sR.1",
    batch: n,
    seqStart: n - 1,
    seqEnd: n,
    events: [],
    marks: [],
    sync: [],
    ...extra,
  });
  assert.equal(
    await controller.handleHistoryBatch({ epoch: 0, batch: b(1, { boot: BOOT }) }),
    true,
  );
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: b(2) }), true);

  // A native game edit adopts a remix project:
  // `booted` swaps mid-session while the same worker keeps posting the
  // same segment's batches. The record must move — without the migration
  // every later commit refuses against a key that never saw the boot.
  booted = await savedGame("hc-remix");
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: b(3) }), true);
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: b(4) }), true);
  assert.equal(state.historyUnsaved, null, "no batch is stranded by the key change");

  // The moved record holds the whole stream; a resend dedups under it.
  const { loadGameHistory } = await import("../src/history/historyStorage.ts");
  const moved = await loadGameHistory(targetOf(booted).locator);
  assert.equal(moved?.segments.length, 1);
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: b(4) }), true);

  // A different session's batch under yet another key is a real switch —
  // the migration path does not follow it.
  booted = await savedGame("hc-other");
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: { ...b(1, { boot: BOOT }), segment: "sZ.1" },
    }),
    true,
  );
  assert.equal((await loadGameHistory(targetOf(booted).locator))?.segments.length, 1);
});

test("a paused writer renews its lease and stops renewing when the segment ends", async (t) => {
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  const booted = await savedGame("hc-lease");
  const scheduled: { callback: () => void; cancelled: boolean }[] = [];
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
    scheduleRenewal: (callback, delay) => {
      assert.equal(delay, 30_000);
      const task = { callback, cancelled: false };
      scheduled.push(task);
      return () => {
        task.cancelled = true;
      };
    },
  });
  const batch: HistoryBatch = {
    segment: "sLease.s1",
    batch: 0,
    seqStart: 0,
    seqEnd: 0,
    boot: BOOT,
    events: [],
    marks: [],
    sync: [],
  };
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch }), true);
  assert.equal(scheduled.length, 1);
  now += 30_000;
  const read = t.mock.method(records, "get", () => {
    throw new Error("transient lease read refusal");
  });
  scheduled[0]!.callback();
  await controller.drainHistoryCommits();
  assert.equal(scheduled.length, 2, "renewal rearms while play is paused and no batches arrive");
  assert.notEqual(state.historyUnsaved, null);
  read.mock.restore();
  const { boot: _boot, ...tail } = batch;
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        ...tail,
        batch: 1,
        end: { seq: 0, tick: 0, cycle: 0, reason: "eject" },
      } as HistoryBatch,
    }),
    true,
  );
  assert.equal(scheduled[1]!.cancelled, true);
  assert.equal(state.historyUnsaved, null, "a durable end clears transient lease warnings");
});

test("an old boot resend cannot steal renewal from the current paused segment", async () => {
  const booted = await savedGame("hc-stale-boot");
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  let renew: (() => void) | undefined;
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
    scheduleRenewal: (callback) => {
      renew = callback;
      return () => {
        renew = undefined;
      };
    },
  });
  const first: HistoryBatch = {
    segment: "sStale.s1",
    batch: 0,
    seqStart: 0,
    seqEnd: 0,
    boot: BOOT,
    events: [],
    marks: [],
    sync: [],
  };
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: first }), true);
  const { boot: _boot, ...tail } = first;
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: { ...tail, batch: 1, end: { seq: 0, tick: 0, cycle: 0, reason: "budget" } },
    }),
    true,
  );
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: { ...first, segment: "sStale.s2", batch: 2 },
    }),
    true,
  );
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: first }), true);
  assert.ok(renew);
  renew();
  await controller.drainHistoryCommits();
  assert.equal(state.historyUnsaved, null, "current open segment is renewed, not the ended resend");
  controller.stopWriterRenewal();
});

test("a delayed first batch from a deleted game cannot join a recreated project", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const id = testProjectId("hc-recreated");
  const data = { title: "Original", provider: "stub", model: "stub", files: {}, words: [] };
  const committedLifetime = await saveAuthoredGameWithLifetime(id, data);
  assert.equal(typeof committedLifetime, "string");
  const loaded = (await loadAuthoredGameWithHistoryLifetime(id))!;
  assert.equal(loaded.lifetime, committedLifetime);
  assert.equal(loaded.data.title, "Original");
  const booted = { ...game(id), historyLifetime: loaded.lifetime };
  bindProgressTarget(booted);
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  // The first batch has not even reached storage when another tab removes
  // and reimports the same ID. The boot-time token must still be invalid.
  await clearCachedGame(id);
  assert.equal(await saveAuthoredGame(id, { ...data, title: "Reimported" }), true);
  const first = {
    epoch: 0,
    batch: {
      segment: "old.s1",
      batch: 1,
      seqStart: 0,
      seqEnd: 0,
      events: [],
      marks: [],
      sync: [],
      boot: BOOT,
    },
  };
  assert.equal(await controller.handleHistoryBatch(first), false);
  assert.equal(records.has(`history/${targetOf(booted).locator}`), false);
  assert.equal(state.historyUnsaved?.batches, 1);
  // A newly booted copy of the recreated game can record, while rollover
  // segments from the original worker remain refused.
  const recreated = { ...game(id), historyLifetime: await readHistoryLifetime(id) };
  bindProgressTarget(recreated);
  const fresh = useHistoryController({
    state: { historyPending: 0, historyUnsaved: null },
    getBootedGame: () => recreated,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  assert.notEqual(recreated.historyLifetime, booted.historyLifetime);
  assert.equal(
    await fresh.handleHistoryBatch({ ...first, batch: { ...first.batch, segment: "new.s1" } }),
    true,
  );
  assert.equal(
    await controller.handleHistoryBatch({ ...first, batch: { ...first.batch, segment: "old.s2" } }),
    false,
  );
  const tape = records.get(`history/${targetOf(recreated).locator}`) as {
    segments: { id: string }[];
  };
  assert.deepEqual(
    tape.segments.map((segment) => segment.id),
    ["new.s1"],
  );
  const before = structuredClone([...records.entries()]);
  const stale = targetOf(booted);
  await assert.rejects(
    stageRetainedOriginal(
      stale,
      {
        id: "late-branch",
        boot: BOOT,
        from: { segment: "old.s1", seq: 0, tick: 0 },
        retainedAt: 1,
      },
      booted.historyLifetime,
    ),
    /removed game/,
  );
  await assert.rejects(
    commitStagedOriginal(stale, "late-branch", undefined, booted.historyLifetime),
    /removed game/,
  );
  await assert.rejects(
    clearStagedOriginal(stale, "late-branch", booted.historyLifetime),
    /removed game/,
  );
  await assert.rejects(
    resolveStagedSwap(stale, null, "old.s1", booted.historyLifetime),
    /removed game/,
  );
  await assert.rejects(
    saveHistoryBookmark(
      stale,
      {
        label: "Old session",
        segment: "old.s1",
        seq: 0,
        tick: 0,
        at: 1,
      },
      booted.historyLifetime,
    ),
    /removed game/,
  );
  assert.deepEqual(
    [...records.entries()],
    before,
    "stale metadata writers cannot touch the new lifetime",
  );
});

test("a queued boot batch cannot enter a recreated project's timeline after reload", async (t) => {
  const project = "hc-queued-recreation";
  const original = await savedGame(project);
  let booted = original;
  const state = { historyPending: 0, historyUnsaved: null };
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  const sendBoot = (segment: string, batch: number) =>
    controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment,
        batch,
        seqStart: 0,
        seqEnd: 0,
        events: [],
        marks: [],
        sync: [],
        boot: BOOT,
      },
    });

  // Hold the first append at its boot hash so the other tab can write before
  // it opens a transaction and the second batch stays in the controller queue.
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { subtle } = crypto;
  const digest = subtle.digest.bind(subtle);
  t.mock.method(
    subtle,
    "digest",
    async (...args: Parameters<SubtleCrypto["digest"]>) => {
      entered.resolve();
      await release.promise;
      return digest(...args);
    },
    { times: 1 },
  );
  t.after(() => release.resolve());

  const first = sendBoot("old.s1", 1);
  await entered.promise;
  const queued = sendBoot("old.s2", 2);
  await clearCachedGame(testProjectId(project));
  booted = await savedGame(project);
  const replacement = targetOf(booted);
  assert.notEqual(replacement.locator, targetOf(original).locator);
  const fresh = sendBoot("new.s1", 1);
  release.resolve();

  const outcomes = await Promise.all([first, queued, fresh]);
  const { loadGameHistory } = await import("../src/history/historyStorage.ts");
  const tape = await loadGameHistory(replacement.locator);
  assert.deepEqual(
    tape?.segments.map((segment) => segment.id),
    ["new.s1"],
  );
  assert.deepEqual(outcomes, [false, false, true]);
  assert.equal(state.historyUnsaved, null);
});

test("a removed game's timeline is not owed: nothing is retried or listed unsaved", async (t) => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const id = testProjectId("hc-removed");
  const lifetime = await saveAuthoredGameWithLifetime(id, {
    title: "Removed",
    provider: "stub",
    model: "stub",
    files: {},
    words: [],
  });
  const booted: BootedGame = { ...game(id), historyLifetime: lifetime };
  bindProgressTarget(booted);
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  const batch = (n: number): HistoryBatch => ({
    segment: "sR.1",
    batch: n,
    seqStart: 0,
    seqEnd: 0,
    events: [],
    marks: [],
    sync: [],
    ...(n === 1 ? { boot: BOOT } : {}),
  });
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch(1) }), true);

  // Another tab removes the game: its lifetime guard refuses the next batch,
  // which would sit in the "saving is retrying" ledger for good.
  await clearCachedGame(id);
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch(2) }), false);
  assert.equal(state.historyUnsaved?.batches, 1);

  // Once the game knows it was removed, nothing is owed or written.
  booted.removed = true;
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch(3) }), false);
  assert.equal(state.historyUnsaved, null);
  assert.equal(records.has(`history/${targetOf(booted).locator}`), false);
});

test("an installed game records without a saved project body", async () => {
  const id = "installed-no-body";
  const target = installedProgressTarget({ folder: id }, testRevision(id));
  assert.ok(target !== null);
  const booted: BootedGame = {
    installed: true,
    folder: id,
    title: "Installed game",
    revision: testRevision(id),
    files: {},
    words: [],
    // The installed lifetime is the boot's capture of the locator's receipt.
    historyLifetime: await readHistoryLifetime(target.locator),
  };
  bindProgressTarget(booted);
  assert.equal(records.has(id), false);
  const controller = useHistoryController({
    state: { historyPending: 0, historyUnsaved: null },
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment: "installed.s1",
        batch: 1,
        seqStart: 0,
        seqEnd: 0,
        events: [],
        marks: [],
        sync: [],
        boot: BOOT,
      },
    }),
    true,
  );
  assert.equal(records.has(`history/${target.locator}`), true);
  assert.equal(records.has(id), false);
});

test("an installed folder and a saved project sharing one bare id keep separate tapes through the controller", async () => {
  // The released key spelled both the same way — the bare folder/id — so a
  // same-named installed instance and saved project would have shared one
  // tape. The bound targets resolve to different locators and each stream
  // commits only to its own.
  const saved = await savedGame("shared-caller");
  const installedTarget = installedProgressTarget(
    { folder: "shared-caller" },
    testRevision("game"),
  );
  assert.ok(installedTarget !== null);
  const installed: BootedGame = {
    installed: true,
    folder: "shared-caller",
    title: "Installed shared-caller",
    revision: testRevision("game"),
    files: {},
    words: [],
    historyLifetime: await readHistoryLifetime(installedTarget.locator),
  };
  bindProgressTarget(installed);
  assert.notEqual(targetOf(installed).locator, targetOf(saved).locator);

  let booted = saved;
  const state = { historyPending: 0, historyUnsaved: null };
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });
  const batch = (segment: string): HistoryBatch => ({
    segment,
    batch: 1,
    seqStart: 0,
    seqEnd: 0,
    events: [],
    marks: [],
    sync: [],
    boot: BOOT,
  });
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch("saved.s1") }), true);
  // A different session nonce — not a mid-session relocation: the second
  // tape is a switch, and the installed stream lands under its own locator.
  booted = installed;
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch("inst.s1") }), true);

  const { loadGameHistory } = await import("../src/history/historyStorage.ts");
  assert.deepEqual(
    (await loadGameHistory(targetOf(saved).locator))?.segments.map((s) => s.id),
    ["saved.s1"],
  );
  assert.deepEqual(
    (await loadGameHistory(targetOf(installed).locator))?.segments.map((s) => s.id),
    ["inst.s1"],
  );
});

test("Tests are documents: the first test save keeps the running tape durable and its writer renewable", async () => {
  const original = await savedGame("hc-tests-original");
  const copy = await savedGame("hc-tests-copy");
  const target = targetOf(original);
  const lifetime = original.historyLifetime;
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
  };
  const logs: string[] = [];
  let renew: (() => void) | undefined;
  const controller = useHistoryController({
    state,
    getBootedGame: () => original,
    getProfile: () => "2.936",
    logAgent: (_kind, message) => logs.push(message),
    scheduleRenewal: (callback) => {
      renew = callback;
      return () => {
        renew = undefined;
      };
    },
  });
  const batch = (number: number, code: number, boot = false): HistoryBatch => ({
    segment: "sTestCopy.s1",
    batch: number,
    seqStart: number - 1,
    seqEnd: number,
    events: [{ seq: number - 1, tick: number, cycle: number, cause: { kind: "key", code } }],
    marks: [],
    sync: [],
    ...(boot ? { boot: BOOT } : {}),
  });
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch(1, 65, true) }), true);
  Object.assign(original, {
    projectId: copy.projectId,
    historyLifetime: copy.historyLifetime,
    retainedProgressTarget: { target, lifetime },
  });
  assert.equal(await controller.handleHistoryBatch({ epoch: 0, batch: batch(2, 66) }), true);
  renew!();
  await controller.drainHistoryCommits();
  assert.equal(state.historyUnsaved, null);
  assert.deepEqual(logs, []);
  const { loadGameHistory } = await import("../src/history/historyStorage.ts");
  const recorded = await loadGameHistory(target.locator);
  assert.deepEqual(
    recorded?.segments[0]!.events.map((event) => event.cause),
    [
      { kind: "key", code: 65 },
      { kind: "key", code: 66 },
    ],
  );
  assert.equal(
    await loadGameHistory(targetOf(copy).locator),
    null,
    "test saving does not move the running tape",
  );
  bindProgressTarget(original);
  assert.equal(
    await controller.handleHistoryBatch({ epoch: 0, batch: batch(3, 67) }),
    true,
    "a native game adoption can relocate the same tape to its copy",
  );
  assert.equal((await loadGameHistory(targetOf(copy).locator))?.segments[0]!.events.length, 3);
  controller.stopWriterRenewal();
});

test("a new worker session on the same locator clears stale refused batches and retires an in-flight retry on removal", async () => {
  const booted = await savedGame("hc-same-locator-session");
  const state = {
    historyPending: 0,
    historyUnsaved: null as { batches: number; since: number } | null,
    historyRetry: null as
      | { readonly status: "saving" }
      | { readonly status: "saved" }
      | { readonly status: "failed"; readonly reason: string }
      | null,
  };
  const unsaved = () => state.historyUnsaved;
  const retry = () => state.historyRetry;
  const controller = useHistoryController({
    state,
    getBootedGame: () => booted,
    getProfile: () => "2.936",
    logAgent: () => {},
  });

  // Session A boots, then an unbooted segment in session A is refused.
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment: "sA.s1",
        batch: 1,
        seqStart: 0,
        seqEnd: 0,
        events: [],
        marks: [],
        sync: [],
        boot: BOOT,
      },
    }),
    true,
  );
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment: "sA.s9",
        batch: 2,
        seqStart: 0,
        seqEnd: 1,
        events: [{ seq: 0, tick: 1, cycle: 1, cause: { kind: "key", code: 65 } }],
        marks: [],
        sync: [],
      },
    }),
    false,
  );
  assert.equal(unsaved()?.batches, 1);

  // Starting an in-flight retry then forgetting the removed game must settle
  // cleanly without overwriting historyRetry later.
  const retryPromise = controller.retrySave();
  assert.deepEqual(retry(), { status: "saving" });
  controller.forgetRemovedGame();
  await retryPromise;
  assert.equal(retry(), null);
  assert.equal(unsaved(), null);

  // Refuse a batch in session A again, then boot a new session B on the same
  // locator: session A's stale ledger clears once session B takes ownership.
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment: "sA.s10",
        batch: 3,
        seqStart: 0,
        seqEnd: 1,
        events: [{ seq: 0, tick: 2, cycle: 2, cause: { kind: "key", code: 66 } }],
        marks: [],
        sync: [],
      },
    }),
    false,
  );
  assert.equal(unsaved()?.batches, 1);
  assert.equal(
    await controller.handleHistoryBatch({
      epoch: 0,
      batch: {
        segment: "sB.s1",
        batch: 1,
        seqStart: 0,
        seqEnd: 0,
        events: [],
        marks: [],
        sync: [],
        boot: BOOT,
      },
    }),
    true,
  );
  assert.equal(unsaved(), null);
  controller.stopWriterRenewal();
});
