/**
 * Tapes recorded by released versions replay on this one to the same state.
 * history-1.2.2-paused-reenter.json was recorded by the 1.2.2 worker: a host
 * re-entry, then a pause before the next poll, four paused polls in which 1.2.2
 * ran no cycle, a resume and more polls. Never regenerate it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import {
  historySyncDigest,
  validateHistoryRecording,
  type HistoryBatch,
  type HistoryRecording,
  type HistorySegment,
} from "../../src/agent/history.ts";
import { openContainer } from "../../src/container/container.ts";
import { base64ToBytes, bytesToBase64, sha256Hex } from "../../src/crypto.ts";
import { readGameZip } from "../src/archive/gameZip.ts";
import { decodeTextRows } from "../src/project/gameTypes.ts";
import { createWorkerContext, type WorkerContext } from "../src/worker/context.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createEngineHost } from "../src/worker/host.ts";
import type { WorkerControl, WorkerInbound } from "../src/worker/workerProtocol.ts";
import { testProjectId, testRevision } from "./identity.ts";
import { collectSegments, replayHistorySegment } from "./worker-ctx.ts";

test("a 1.2.2 tape with a re-entry held by a pause replays to its recorded state", () => {
  const tape = JSON.parse(
    readFileSync(new URL("formats/history-1.2.2-paused-reenter.json", import.meta.url), "utf8"),
  ) as { batches: HistoryBatch[]; final: { v40: number; v41: number; digest: string } };
  const [segment] = collectSegments(
    tape.batches.map((batch) => ({ type: "historyBatch", epoch: 0, batch }) as WorkerControl),
  );
  const replayed = replayHistorySegment(segment!);
  assert.equal(replayed.error, null);
  assert.equal(replayed.incompatible, null, "every recorded sync mark is reached");
  assert.equal(replayed.diverged, null, "every verified sync mark holds");
  const engine = replayed.ctx.run.engine!;
  assert.deepEqual([engine.vars[40], engine.vars[41]], [tape.final.v40, tape.final.v41]);
  assert.equal(historySyncDigest(engine), tape.final.digest);
});

test("every released anchor in history-1.2.2-paused-reenter.json and project-v1.zip restores and replays without rewriting stored bytes", async () => {
  const tapeBytes = readFileSync(
    new URL("formats/history-1.2.2-paused-reenter.json", import.meta.url),
  );
  const tapeBefore = tapeBytes.slice();
  const tape = JSON.parse(new TextDecoder().decode(tapeBytes)) as {
    batches: HistoryBatch[];
    final: { v40: number; v41: number; digest: string };
  };
  const [tapeSegment] = collectSegments(
    tape.batches.map((batch) => ({ type: "historyBatch", epoch: 0, batch }) as WorkerControl),
  );
  assert.equal(tapeSegment!.anchors.length, 3);
  const segmentBefore = structuredClone(tapeSegment!);
  for (let i = 0; i < tapeSegment!.anchors.length; i++) {
    const replayed = replayHistorySegment(tapeSegment!, { anchor: i });
    assert.equal(replayed.error, null, `1.2.2 anchor ${i} must restore and replay`);
    assert.equal(replayed.incompatible, null, `1.2.2 anchor ${i} reaches every sync mark`);
    assert.equal(replayed.diverged, null);
    const engine = replayed.ctx.run.engine!;
    assert.deepEqual([engine.vars[40], engine.vars[41]], [tape.final.v40, tape.final.v41]);
    assert.equal(historySyncDigest(engine), tape.final.digest);
  }
  assert.deepEqual(tapeSegment, segmentBefore, "anchor replay must not mutate the segment");
  assert.deepEqual(tapeBytes, tapeBefore);

  // State verification still rejects a released anchor whose fingerprint does not match its state.
  const tampered = structuredClone(tapeSegment!);
  tampered.anchors[0]!.rng ^= 1;
  const rejected = replayHistorySegment(tampered, { anchor: 0 });
  assert.match(rejected.error ?? "", /semantic fingerprint does not hold/);

  const tamperedImage = structuredClone(tapeSegment!);
  const imgBytes = base64ToBytes(tamperedImage.anchors[0]!.image);
  const v40Offset = 38 + 31 + 2 + 7 + 40;
  imgBytes[v40Offset] = imgBytes[v40Offset]! ^ 1; // Flip v40 inside save block 1 while keeping v1 header byte.
  tamperedImage.anchors[0]!.image = bytesToBase64(imgBytes);
  const rejectedImage = replayHistorySegment(tamperedImage, { anchor: 0 });
  assert.match(rejectedImage.error ?? "", /semantic fingerprint does not hold/);

  const zipBytes = new Uint8Array(readFileSync(new URL("formats/project-v1.zip", import.meta.url)));
  const zipBefore = zipBytes.slice();
  const project = await readGameZip(zipBytes);
  const projectSegments = project.history!.recording.segments;
  assert.equal(projectSegments.length, 1);
  assert.equal(projectSegments[0]!.anchors.length, 5);
  for (const segment of projectSegments) {
    const before = structuredClone(segment);
    for (let i = 0; i < segment.anchors.length; i++) {
      const replayed = replayHistorySegment(segment, { anchor: i });
      assert.equal(replayed.error, null, `project-v1.zip anchor ${i} must restore and replay`);
      assert.equal(
        replayed.incompatible,
        null,
        `project-v1.zip anchor ${i} reaches every sync mark`,
      );
      assert.equal(replayed.diverged, null);
    }
    assert.deepEqual(segment, before);
  }
  assert.deepEqual(zipBytes, zipBefore);
});

test("released events after an anchor reach later sync marks without replacing the event stream", () => {
  const tape = JSON.parse(
    readFileSync(new URL("formats/history-1.2.2-paused-reenter.json", import.meta.url), "utf8"),
  ) as { batches: HistoryBatch[]; final: { v40: number; v41: number; digest: string } };
  const [segment] = collectSegments(
    tape.batches.map((batch) => ({ type: "historyBatch", epoch: 0, batch }) as WorkerControl),
  );
  const before = structuredClone(segment!);
  const anchor = segment!.anchors[0]!;
  assert.deepEqual(
    segment!.events.map((event) => event.cause.kind),
    ["reenter", "pause", "pause"],
  );
  assert.ok(segment!.events.every((event) => event.tick > anchor.tick));
  assert.ok(segment!.sync.some((mark) => mark.tick > anchor.tick && mark.seq > anchor.seq));
  const replayed = replayHistorySegment(segment!, { anchor: 0 });
  assert.equal(replayed.error, null);
  assert.equal(replayed.diverged, null);
  assert.equal(replayed.incompatible, null);
  assert.equal(replayed.applied, 3, "the real re-entry and pause events were consumed");
  assert.equal(replayed.tick, 52);
  assert.equal(historySyncDigest(replayed.ctx.run.engine!), tape.final.digest);
  assert.deepEqual(segment, before);

  // A later released combined-digest mark is unverified, but must still be
  // reachable. Move it before the last real event to prove the check runs.
  const unreachable = structuredClone(segment!);
  unreachable.sync.find((mark) => mark.seq > anchor.seq)!.tick = 27;
  const rejected = replayHistorySegment(unreachable, { anchor: 0 });
  assert.equal(rejected.error, null);
  assert.equal(
    rejected.diverged,
    null,
    "released combined digests cannot claim verified divergence",
  );
  assert.match(rejected.incompatible?.detail ?? "", /sync mark unreachable/);
});

/**
 * Recorded by the released v1.3.6 worker (tag `v1.3.6`): a two-room game starts and runs cycles in
 * room 1, room 3 (`logic:3` and `picture:3`) arrives via `patch` and the hero walks east into it,
 * updated `WORDS.TOK`, `OBJECT` and `TESTS.JSON` arrive via `patchMetadata`, and a later cycle uses
 * the new word (`ring`), dismisses the print window, and walks further. Never regenerate it.
 */
interface ReleasedPatchPoint {
  readonly tick: number;
  readonly cycle: number;
  readonly room: number;
  readonly score: number;
  readonly vars: readonly number[];
  readonly flags: readonly number[];
  readonly digest: string;
  readonly visual: string;
  readonly priority: string;
  readonly text: readonly string[];
  readonly ego: { readonly x: number; readonly y: number };
  readonly files: Record<string, string>;
  readonly words: readonly [string, number][];
}

interface ReleasedPatchFixture {
  readonly release: string;
  readonly segments: HistorySegment[];
  readonly files: Record<string, string>;
  readonly points: {
    readonly beforePatch: ReleasedPatchPoint;
    readonly afterPatch: ReleasedPatchPoint;
    readonly afterPatchMeta: ReleasedPatchPoint;
    readonly final: ReleasedPatchPoint;
  };
}

function loadReleasedPatchFixture(): ReleasedPatchFixture {
  return JSON.parse(
    gunzipSync(
      readFileSync(new URL("formats/history-1.3.6-patch.json.gz", import.meta.url)),
    ).toString(),
  ) as ReleasedPatchFixture;
}

function assertContextMatchesPoint(ctx: WorkerContext, point: ReleasedPatchPoint, label: string) {
  const engine = ctx.run.engine!;
  const state = engine.readState();
  const { text, visual } = engine.getPresentation();
  const priority = engine.getPictureSurface().priority;
  assert.equal(engine.vars[0], point.room, `${label}: room`);
  assert.equal(engine.vars[3], point.score, `${label}: score`);
  assert.deepEqual([...engine.vars], point.vars, `${label}: vars`);
  assert.deepEqual([...engine.flags], point.flags, `${label}: flags`);
  assert.equal(historySyncDigest(engine), point.digest, `${label}: digest`);
  assert.deepEqual({ x: state.egoX, y: state.egoY }, point.ego, `${label}: ego`);
  assert.equal(sha256Hex(visual), point.visual, `${label}: visual frame`);
  assert.equal(sha256Hex(priority), point.priority, `${label}: priority frame`);
  assert.deepEqual(decodeTextRows(text), point.text, `${label}: text rows`);
  assert.deepEqual(
    [...ctx.boot.liveDictionary.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    point.words,
    `${label}: live dictionary`,
  );
  const files = Object.fromEntries(
    [...engine.containerFiles]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, bytes]) => [name, sha256Hex(bytes)]),
  );
  assert.deepEqual(files, point.files, `${label}: container files`);
}

test("a v1.3.6 timeline carrying patch and patchMeta replays to the same state and frame from every anchor", () => {
  const fixture = loadReleasedPatchFixture();
  assert.equal(fixture.release, "1.3.6");
  assert.equal(fixture.segments.length, 1);
  const segment = fixture.segments[0]!;
  const validated = validateHistoryRecording({
    version: 3,
    identity: { project: testProjectId("patch-136"), revision: testRevision("patch-136") },
    profile: "2.936",
    resourceSet: segment.boot.resourceSet,
    startedAt: 0,
    segments: structuredClone(fixture.segments),
  } satisfies HistoryRecording);
  assert.deepEqual(validated.segments, fixture.segments, "reading it changes nothing");

  const patchCauses = segment.events.filter(({ cause }) => cause.kind === "patch");
  const metaCauses = segment.events.filter(({ cause }) => cause.kind === "patchMeta");
  assert.equal(patchCauses.length, 2, "stream holds both patched room resources (logic + picture)");
  assert.equal(metaCauses.length, 1, "stream holds patchMeta");
  assert.ok(
    metaCauses[0]!.cause.kind === "patchMeta" &&
      metaCauses[0]!.cause.words !== undefined &&
      metaCauses[0]!.cause.object !== undefined &&
      metaCauses[0]!.cause.tests !== undefined,
    "patchMeta carries words, object and tests",
  );

  for (const anchor of [undefined, ...segment.anchors.keys()]) {
    const drive = replayHistorySegment(segment, anchor === undefined ? {} : { anchor });
    const from = `from ${anchor ?? "start"}`;
    assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null], from);
    assertContextMatchesPoint(drive.ctx, fixture.points.final, from);
  }
});

test("a v1.3.6 timeline carrying patch and patchMeta rewinds cleanly before and after each patch", (t) => {
  const fixture = loadReleasedPatchFixture();
  const segment = fixture.segments[0]!;
  const { beforePatch, afterPatch, afterPatchMeta, final } = fixture.points;
  const recording = validateHistoryRecording({
    version: 3,
    identity: { project: testProjectId("patch-136-rewind"), revision: testRevision("patch-136") },
    profile: "2.936",
    resourceSet: segment.boot.resourceSet,
    startedAt: 0,
    segments: structuredClone(fixture.segments),
  } satisfies HistoryRecording);

  const bootFiles = Object.fromEntries(
    Object.entries(segment.boot.files).map(([name, data]) => [name, base64ToBytes(data)]),
  );
  const control: WorkerControl[] = [];
  let now = 0;
  const ctx = createWorkerContext({
    control: (message) => control.push(message),
    presentation: () => {},
    now: () => now,
    seedWord: () => 4711,
  });
  ctx.host = createEngineHost(ctx);
  t.after(() => ctx.fns.stopTimers());
  const send = (message: WorkerInbound) => onWorkerMessage(ctx, message);
  const tick = (polls = 1) => {
    for (let i = 0; i < polls; i++) {
      now += 50;
      ctx.fns.hostTick();
    }
  };
  send({
    type: "boot",
    profile: "2.936",
    files: bootFiles,
    words: segment.boot.dictionary.map(([word, id]) => [word, id] as [string, number]),
  });
  ctx.fns.stopTimers();
  tick(4);

  let nextId = 1;
  const openViewAt = (targetTick: number) => {
    const id = nextId++;
    send({ type: "pause", paused: true });
    send({ type: "historyViewStart", id, recording, segment: 0, tick: targetTick });
    const view = control.findLast((m) => m.type === "historyView" && m.id === id);
    assert.ok(view?.type === "historyView" && view.final && view.canResume, JSON.stringify(view));
    assert.equal(view.error, null);
    assert.equal(view.diverged, null);
    return view;
  };
  const seekViewTo = (targetTick: number) => {
    const id = nextId++;
    send({ type: "historyViewSeek", id, segment: 0, tick: targetTick });
    const view = control.findLast((m) => m.type === "historyView" && m.id === id);
    assert.ok(view?.type === "historyView" && view.final && view.canResume, JSON.stringify(view));
    assert.equal(view.error, null);
    assert.equal(view.diverged, null);
    return view;
  };
  const takeView = (view: Extract<WorkerControl, { type: "historyView" }>) => {
    const id = nextId++;
    send({
      type: "historyViewTake",
      id,
      generation: view.generation,
      segment: 0,
      tick: view.tick,
      seq: view.seq,
    });
    const taken = control.findLast((m) => m.type === "historyTaken" && m.id === id);
    assert.ok(taken?.type === "historyTaken" && taken.ok, JSON.stringify(taken));
    ctx.fns.stopTimers();
  };

  // Start at the end, then scrub backward across patchMeta and patch.
  openViewAt(final.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, final, "view at final");

  seekViewTo(afterPatchMeta.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, afterPatchMeta, "rewind after patchMeta");
  assert.ok(ctx.view.drive!.ctx.run.engine!.containerFiles.has("TESTS.JSON"));
  assert.ok(ctx.view.drive!.ctx.boot.liveDictionary.has("ring"));

  seekViewTo(afterPatch.tick);
  assertContextMatchesPoint(
    ctx.view.drive!.ctx,
    afterPatch,
    "rewind after patch, before patchMeta",
  );
  assert.equal(ctx.view.drive!.ctx.run.engine!.containerFiles.has("TESTS.JSON"), false);
  assert.equal(ctx.view.drive!.ctx.boot.liveDictionary.has("ring"), false);
  const afterPatchContainer = openContainer(ctx.view.drive!.ctx.run.engine!.containerFiles);
  assert.ok(afterPatchContainer.getResource("logic", 3) !== null);
  assert.ok(afterPatchContainer.getResource("picture", 3) !== null);

  seekViewTo(beforePatch.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, beforePatch, "rewind before patch");
  const beforePatchContainer = openContainer(ctx.view.drive!.ctx.run.engine!.containerFiles);
  assert.equal(beforePatchContainer.getResource("logic", 3), null);
  assert.equal(beforePatchContainer.getResource("picture", 3), null);

  // Scrub forward across patch and patchMeta again, reusing the drive from beforePatch.
  seekViewTo(afterPatch.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, afterPatch, "forward across patch");
  seekViewTo(afterPatchMeta.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, afterPatchMeta, "forward across patchMeta");
  seekViewTo(final.tick);
  assertContextMatchesPoint(ctx.view.drive!.ctx, final, "forward to final");

  // Resume from before patch, after patch, and after patchMeta and verify live adoption.
  takeView(openViewAt(beforePatch.tick));
  assertContextMatchesPoint(ctx, beforePatch, "adopted before patch");
  assert.equal(openContainer(ctx.run.engine!.containerFiles).getResource("logic", 3), null);

  takeView(openViewAt(afterPatch.tick));
  assertContextMatchesPoint(ctx, afterPatch, "adopted after patch");
  assert.equal(ctx.boot.liveDictionary.has("ring"), false);

  takeView(openViewAt(afterPatchMeta.tick));
  assertContextMatchesPoint(ctx, afterPatchMeta, "adopted after patchMeta");
  send({ type: "pause", paused: false });
  ctx.fns.stopTimers();
  send({ type: "input", text: "ring" });
  tick(3);
  assert.equal(ctx.run.engine!.vars[81], 1, "resumed session after patchMeta recognizes new word");
  assert.equal(ctx.run.engine!.vars[3], 5, "resumed session scores from new word");
});
