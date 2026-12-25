/** Player rule: Undo rewind reaches back through many Updates, because the timeline keeps an Update by what it changed. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import {
  HISTORY_SEGMENT_BYTE_LIMIT,
  validateHistoryRecording,
  type HistoryBatch,
  type HistoryEventCause,
  type HistorySegment,
} from "../../src/agent/history.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import {
  PROJECT_WORKSPACE_LIMITS,
  readProjectWorkspace,
  writeProjectWorkspace,
} from "../../src/authoring/projectWorkspace.ts";
import { openContainer } from "../../src/container/container.ts";
import { sha256Hex } from "../../src/crypto.ts";
import { appendHistoryBatch, loadGameHistory } from "../src/history/historyStorage.ts";
import { historyArchiveData, readHistoryArchive } from "../src/archive/historyArchive.ts";
import { bytesToBase64 } from "../src/project/bytes.ts";
import { installedProgressTarget } from "../src/project/progressTarget.ts";
import { openRecordedImage } from "../src/worker/recordedImage.ts";
import { testRevision } from "./identity.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import {
  compile,
  create,
  DOCUMENTS,
  game,
  image,
  NEW_PICTURE,
  NEW_ROOM,
  picture,
  restart,
  stored,
} from "./updated-game.ts";
import { replayHistorySegment } from "./worker-ctx.ts";

const RECORDS = installIndexedDbFixture();

type Create = Awaited<ReturnType<typeof create>>;
type Update = Extract<HistoryEventCause, { kind: "projectImage" }>;
type Segment = HistorySegment;

const updates = (segment: Segment): Update[] =>
  segment.events.flatMap(({ cause }) => (cause.kind === "projectImage" ? [cause] : []));
const keys = (update: Update) => update.documents.documents.map(({ key }) => key);
const resources = (update: Update) => update.patch?.resources.map((r) => `${r.kind}:${r.num}`);

/** The stretch plays to the game as it stands, from its start and from every point it kept. */
function assertPlays(segment: Segment, h: Create): void {
  for (const anchor of [undefined, ...segment.anchors.keys()]) {
    const drive = replayHistorySegment(segment, anchor === undefined ? {} : { anchor });
    const from = `from ${anchor ?? "the start"}`;
    assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null], from);
    assert.deepEqual(game(drive.ctx), game(h.ctx), from);
    assert.deepEqual(image(drive.ctx), image(h.ctx), from);
    assert.deepEqual(
      new Map(drive.ctx.run.engine!.containerFiles),
      new Map(h.ctx.run.engine!.containerFiles),
      from,
    );
    assert.equal(drive.ctx.boot.project!.documentId, updates(segment).at(-1)!.documentId, from);
  }
}

/** A PICTURE with the place kept, a LOGIC with a restart, a word, and all of it back again. */
function someUpdates(h: Create): void {
  const play = () => {
    h.cycles(70);
    h.ctx.fns.historyFlush();
  };
  h.update(NEW_PICTURE);
  play();
  h.update(NEW_ROOM, restart());
  play();
  h.update({ ...NEW_ROOM, words: '[["look",10],["sit",11]]' });
  play();
  h.update(DOCUMENTS);
  play();
}

test("several Updates in a row each keep only what they changed and play back to the same game", async (t) => {
  const h = await create(t);
  someUpdates(h);
  const segments = stored(h.segments()).segments;
  assert.equal(segments.length, 1);
  const segment = segments[0]!;
  assert.deepEqual(updates(segment).map(keys), [
    ["picture:1"],
    ["logic:1"],
    ["words"],
    ["logic:1", "picture:1", "words"],
  ]);
  assert.deepEqual(updates(segment).map(resources), [
    ["picture:1"],
    ["logic:1"],
    [],
    ["logic:1", "picture:1"],
  ]);
  for (const update of updates(segment)) {
    assert.equal(update.files, undefined);
    assert.ok(JSON.stringify(update).length < 5_000);
  }
  assert.ok(segment.anchors.length > 3, "the timeline kept points between the Updates");
  assertPlays(segment, h);
});

test("a room the Agent wrote between two Updates stays in the game Undo rewind goes back to", async (t) => {
  const room = {
    "logic:9": "if (isset(f5)) { load.pic(v0); draw.pic(v0); show.pic(); } return;",
    "picture:9": "vis 9\nfill 1,1\nend\n",
  };
  const made = openContainer(new Map(Object.entries(compile({ ...NEW_PICTURE, ...room }).files)));
  const written = (["logic", "picture"] as const).map((kind) => ({
    kind,
    num: 9,
    data: Array.from(made.getResource(kind, 9)!),
  }));
  const h = await create(t, { authorRooms: true });
  h.update(NEW_PICTURE);
  h.cycles(3);
  h.send({ type: "debugWrite", id: 60, flags: [[91, 1]] });
  h.cycles(2);
  const asked = h.control.findLast((message) => message.type === "hostRequest");
  assert.ok(asked?.type === "hostRequest" && asked.op === "room");
  h.send({
    type: "hostAnswer",
    generation: h.ctx.run.generation,
    id: asked.id,
    response: JSON.stringify({ room: 9, resources: written }),
  });
  h.cycles(4);
  assert.equal(h.ctx.run.engine!.vars[0], 9);
  h.update({ ...NEW_PICTURE, ...room });
  h.cycles(3);
  h.update({ ...NEW_ROOM, ...room, "picture:9": "vis 7\nfill 1,1\nend\n" }, restart(9));
  h.cycles(70);
  const segment = stored(h.segments()).segments[0]!;
  assert.deepEqual(
    segment.events
      .map(({ cause }) => cause.kind)
      .filter((kind) => /projectImage|answer|reenter/.test(kind)),
    ["projectImage", "answer", "projectImage", "projectImage", "reenter"],
  );
  assert.deepEqual(updates(segment).map(keys), [
    ["picture:1"],
    ["logic:9", "picture:9"],
    ["logic:1", "picture:9"],
  ]);
  assertPlays(segment, h);
});

test("an Update after a full stretch builds on the stretch that follows it", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE);
  h.cycles(3);
  // The next batch finds the stretch full, as eight megabytes of play would.
  h.ctx.history.segmentBytes = HISTORY_SEGMENT_BYTE_LIMIT;
  h.cycles(70);
  h.update(NEW_ROOM);
  h.cycles(70);
  const segments = stored(h.segments()).segments;
  assert.equal(segments.length, 2);
  assert.equal(segments[0]!.end?.reason, "budget");
  assert.deepEqual(
    segments.map(updates).map((list) => list.map(keys)),
    [[["picture:1"]], [["logic:1"]]],
  );
  assert.equal(replayHistorySegment(segments[0]!).error, null);
  assertPlays(segments[1]!, h);
});

/** Watch the timeline at a moment and take the game back to it. */
function resumeFrom(h: Create, segments: Segment[], segment: number, tick: number): void {
  h.send({ type: "pause", paused: true });
  h.send({ type: "historyViewStart", id: 10, recording: stored(segments), segment, tick });
  const view = h.control.findLast((message) => message.type === "historyView");
  assert.ok(view?.type === "historyView" && view.canResume, JSON.stringify(view?.error));
  h.send({
    type: "historyViewTake",
    id: 20,
    generation: view.generation,
    segment,
    tick: view.tick,
    seq: view.seq,
  });
  const taken = h.control.findLast((message) => message.type === "historyTaken");
  assert.ok(taken?.type === "historyTaken" && taken.ok, JSON.stringify(taken));
  h.ctx.fns.stopTimers();
  h.send({ type: "pause", paused: false });
  h.ctx.fns.stopTimers();
}

test("a new branch from between two Updates starts with that game and takes Updates of its own", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE, restart());
  h.cycles(30);
  const between = h.ctx.run.cycle.tickCount - h.ctx.history.tickBase;
  h.cycles(30);
  h.update(NEW_ROOM, restart());
  h.cycles(30);
  resumeFrom(h, h.segments(), 0, between);
  assert.deepEqual([picture(h.ctx), h.ctx.run.engine!.vars[81]], [4, 1]);
  h.cycles(3);
  h.update({ ...NEW_PICTURE, "picture:2": "vis 6\nfill 1,1\nend\n" }, restart(2));
  h.cycles(70);
  const branch = stored(h.segments()).segments.at(-1)!;
  assert.ok(branch.boot.resumedFrom);
  assert.deepEqual(updates(branch).map(keys), [["picture:2"]]);
  assertPlays(branch, h);
});

const LIFETIME = "initial";
async function keep(name: string, batches: readonly HistoryBatch[]) {
  const target = installedProgressTarget({ folder: name }, testRevision("update"))!;
  const kept: boolean[] = [];
  for (const batch of batches)
    kept.push(await appendHistoryBatch(target, batch, "2.936", LIFETIME).catch(() => false));
  return { target, kept };
}
/** What one play session posted to storage, an Update in every batch after the first. */
async function session(t: TestContext, last: Readonly<Record<string, string>> = DOCUMENTS) {
  const h = await create(t);
  for (const documents of [NEW_PICTURE, NEW_ROOM, last]) {
    h.ctx.fns.historyFlush();
    h.update(documents);
    h.cycles(2);
  }
  h.ctx.fns.historyFlush();
  const batches = h.control.flatMap((m) => (m.type === "historyBatch" ? [m.batch] : []));
  const holding = batches.flatMap((batch, i) =>
    batch.events.some(({ cause }) => cause.kind === "projectImage") ? [i] : [],
  );
  assert.equal(holding.length, 3);
  return { h, batches, holding };
}

test("a refused write of an Update holds the later ones back until it is saved again", async (t) => {
  const { h, batches, holding } = await session(t);
  const second = holding[1]!;
  const set = RECORDS.set;
  t.after(() => {
    RECORDS.set = set;
  });
  await keep("update-refused", batches.slice(0, second));
  RECORDS.set = () => {
    throw new Error("Browser storage quota");
  };
  assert.deepEqual((await keep("update-refused", [batches[second]!])).kept, [false]);
  RECORDS.set = set;
  assert.equal(
    (await keep("update-refused", batches.slice(second + 1))).kept.some(Boolean),
    false,
    "nothing is kept after a gap",
  );
  const { target } = await keep("update-refused", []);
  const before = (await loadGameHistory(target.locator))!.segments[0]!;
  assert.deepEqual(updates(before).map(keys), [["picture:1"]]);
  assert.equal(replayHistorySegment(before).error, null);
  assert.equal((await keep("update-refused", batches.slice(second))).kept.every(Boolean), true);
  assertPlays((await loadGameHistory(target.locator))!.segments[0]!, h);
});

test("closing before an Update is saved leaves a timeline that plays to the last saved one", async (t) => {
  const { batches, holding } = await session(t);
  const { target } = await keep("update-closed", batches.slice(0, holding[2]!));
  const segment = (await loadGameHistory(target.locator))!.segments[0]!;
  assert.deepEqual(updates(segment).map(keys), [["picture:1"], ["logic:1"]]);
  const drive = replayHistorySegment(segment);
  assert.deepEqual([drive.error, drive.diverged], [null, null]);
  assert.deepEqual(
    [picture(drive.ctx), drive.ctx.boot.project!.documentId],
    [4, updates(segment)[1]!.documentId],
  );
});

test("two tabs with the same game keep their Updates apart in one timeline", async (t) => {
  const one = await session(t);
  const two = await session(t, { ...DOCUMENTS, "picture:1": "vis 7\nfill 1,1\nend\n" });
  const posted = [one, two].flatMap(({ batches }) => batches.map((batch, i) => ({ i, batch })));
  const { target, kept } = await keep(
    "update-tabs",
    posted.sort((a, b) => a.i - b.i).map(({ batch }) => batch),
  );
  assert.ok(kept.every(Boolean));
  const { segments } = (await loadGameHistory(target.locator))!;
  assert.equal(segments.length, 2);
  assertPlays(segments[0]!, one.h);
  assertPlays(segments[1]!, two.h);
});

/**
 * The same play recorded by each release, as a version 2 and a version 3 game: a PICTURE, then a
 * LOGIC and a word, with the place kept, then a restart into the other room. 1.3.5 kept every
 * Update whole; the files are as they were after the last one. Never regenerate them.
 */
const released = (name: string) =>
  JSON.parse(
    gunzipSync(readFileSync(new URL(`./formats/${name}.json.gz`, import.meta.url))).toString(),
  ) as { games: { segments: Segment[]; files: Record<string, string> }[] };

for (const name of ["history-1.3.5-update", "history-1.3.6-update"])
  test(`${name} plays to the same game files, byte for byte, from every point it kept`, () => {
    for (const { segments, files } of released(name).games) {
      assert.deepEqual(stored(segments).segments, segments, "reading it changes nothing");
      for (const segment of segments)
        for (const anchor of [undefined, ...segment.anchors.keys()]) {
          const drive = replayHistorySegment(segment, anchor === undefined ? {} : { anchor });
          assert.deepEqual([drive.error, drive.diverged, drive.incompatible], [null, null, null]);
          if (segment !== segments.at(-1)) continue;
          const now = [...drive.ctx.run.engine!.containerFiles].map(([file, bytes]) => [
            file,
            sha256Hex(bytes),
          ]);
          assert.deepEqual(Object.fromEntries(now), files);
        }
    }
  });

test("a project file brings the short Updates back, beside a timeline from 1.3.5", async (t) => {
  const h = await create(t);
  someUpdates(h);
  const recording = stored(h.segments());
  recording.segments.unshift(released("history-1.3.5-update").games[0]!.segments[0]!);
  const read = readHistoryArchive(new TextEncoder().encode(historyArchiveData({ recording })));
  assert.equal(replayHistorySegment(read.recording.segments[0]!).error, null);
  assertPlays(read.recording.segments[1]!, h);
});

test("a damaged Update stops only its own stretch of the timeline", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE);
  h.cycles(70);
  h.update(NEW_ROOM);
  h.cycles(70);
  h.ctx.history.segmentBytes = HISTORY_SEGMENT_BYTE_LIMIT;
  h.cycles(70);
  h.update(DOCUMENTS);
  h.cycles(70);
  const damaged = structuredClone(h.segments());
  const update = updates(damaged[0]!)[1]!;
  update.documents = writeProjectWorkspace({ "logic:1": "return; [ not what the project held" });
  const segments = stored(damaged).segments;
  const stopped = replayHistorySegment(segments[0]!);
  assert.match(stopped.error ?? "", /does not match its project/);
  assert.equal(picture(stopped.ctx), 4, "it plays up to the damaged Update");
  const last = segments[0]!.anchors.length - 1;
  assert.match(
    replayHistorySegment(segments[0]!, { anchor: last }).error ?? "",
    /does not match its project/,
  );
  assertPlays(segments[1]!, h);
});

const whole = (
  files: ReadonlyMap<string, Uint8Array>,
  documents: Readonly<Record<string, string | Uint8Array>>,
): Update => ({
  kind: "projectImage",
  files: Object.fromEntries([...files].map(([name, bytes]) => [name, bytesToBase64(bytes)])),
  documents: writeProjectWorkspace(documents),
  documentId: projectDocumentId(documents, sha256Hex),
  nativeChanged: true,
});

test("an Update that a list of changes cannot hold is kept whole", async (t) => {
  const h = await create(t);
  const { boot } = h.segments()[0]!;
  const start = new Map(h.ctx.run.engine!.containerFiles);
  const documents = readProjectWorkspace(boot.project!.documents);
  const { "logic:2": _, ...fewer } = documents;
  const removed = openContainer(start);
  removed.putResources([{ kind: "logic", num: 2, payload: null }]);
  const many = openContainer(start);
  many.putResources(
    (["picture", "sound"] as const).flatMap((kind) =>
      Array.from({ length: 129 }, (_, num) => ({ kind, num, payload: new Uint8Array([255, num]) })),
    ),
  );
  const repacked = new Map(start).set("VOL.0", new Uint8Array([...start.get("VOL.0")!, 0]));
  for (const [what, files, sources] of [
    ["a part that disappears", start, fewer],
    ["a resource that disappears", removed.files, documents],
    ["more than 256 changed resources", many.files, documents],
    ["files packed another way", repacked, documents],
  ] as const) {
    const recorded = openRecordedImage({ files: start, profile: "2.936", project: boot.project });
    const update = whole(files, sources);
    assert.equal(recorded.shorten(update), update, what);
    const next = recorded.shorten(whole(files, { ...sources, words: '[["sit",11]]' }));
    assert.deepEqual([next.files, keys(next)], [undefined, ["words"]], `after ${what}`);
    assert.deepEqual(new Map(recorded.files()), new Map(files));
  }
});

test("a small timeline cannot grow into a project larger than one can be", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE);
  const [segment] = h.segments();
  const update = updates(segment!)[0]!;
  const grow = (parts: number, key: (n: number) => string, content: string) => {
    const recording = openRecordedImage({
      files: h.ctx.run.engine!.containerFiles,
      profile: "2.936",
      project: segment!.boot.project,
    });
    for (let n = 0; n < parts; n++) {
      const part = { [key(n)]: content };
      recording.record({
        ...update,
        documents: writeProjectWorkspace(part),
        patch: { resources: [] },
      });
    }
    return recording;
  };
  const many = PROJECT_WORKSPACE_LIMITS.maxDocuments;
  assert.throws(
    () => grow(many, (n) => `attachment:${String(n).padStart(64, "0")}`, "x").project(),
    /at most 1031 documents/,
  );
  assert.throws(
    () => grow(9, (n) => `picture:${100 + n}`, "x".repeat(3_900_000)).project(),
    /total workspace limit/,
  );
});

test("the timeline refuses an Update that is both whole and short, or in an older format", async (t) => {
  const h = await create(t);
  h.update(NEW_PICTURE);
  const recording = stored(h.segments());
  const change = (edit: (update: Record<string, unknown>) => void, version = 3) => {
    const copy = structuredClone(recording);
    edit(updates(copy.segments[0]!)[0]! as unknown as Record<string, unknown>);
    return () => validateHistoryRecording({ ...copy, version });
  };
  assert.throws(
    change((update) => (update["files"] = {})),
    /replaces the project files/,
  );
  assert.throws(
    change(() => {}, 2),
    /requires? recording version 3/,
  );
  assert.throws(
    change((update) => delete update["patch"]),
    /project files must be a bounded map/,
  );
  assert.throws(
    change(
      (update) =>
        (update["patch"] = {
          resources: Array.from({ length: 257 }, (_, num) => ({ kind: "view", num, data: "eA==" })),
        }),
    ),
  );
  assert.doesNotThrow(change(() => {}));
});
