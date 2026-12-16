import assert from "node:assert/strict";
import { test } from "node:test";
import { adoptResumePoint } from "../src/worker/resumePoint.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { HISTORY_FORMAT_VERSION, validateHistoryRecording } from "../../src/agent/history.ts";
import { testProjectId, testRevision } from "./identity.ts";
import {
  collectSegments,
  gameContainer,
  replayHistorySegment,
  workerHarness,
} from "./worker-ctx.ts";

function parserGame(extra = "") {
  const container = gameContainer(
    [
      `if (!isset(f200)) {
          set(f200); load.pic(v0); draw.pic(v0); show.pic(); accept.input();
        }
        assignv(v100,v19);
        if (isset(f2)) { increment(v101); }
        ${extra}
        return;`,
      "return;",
    ],
    (game) => game.putResource("picture", 0, Uint8Array.of(0xff)),
  );
  const { ctx, control, presentation } = workerHarness(container);
  ctx.boot.currentBootFiles = new Map(container.files);
  ctx.fns.tickEngine();
  const edit = (text: string) => ctx.fns.onEdit({ type: "edit", text });
  const submit = (text: string) => ctx.fns.onInput({ type: "input", text });
  const enter = () => ctx.fns.onKey({ type: "key", code: 13 });
  const observed = () => {
    const engine = ctx.run.engine!;
    return [engine.vars[100], engine.vars[101], engine.inputEdit];
  };
  return { ctx, control, presentation, edit, submit, enter, observed, container };
}

for (const transfer of [false, true]) {
  test(`an empty Enter leaves the following draft for the next Enter${transfer ? " after a direction release" : ""}`, () => {
    const { ctx, enter, edit, observed } = parserGame();
    enter();
    if (transfer) ctx.fns.onDirection({ type: "direction", dir: 0, releaseEligible: true });
    edit("open gate");
    ctx.fns.tickEngine();
    assert.deepEqual(observed(), [13, 0, "open gate"]);
    enter();
    ctx.fns.tickEngine();
    assert.deepEqual(observed(), [13, 1, ""]);
    edit("look");
    assert.equal(ctx.run.engine!.inputEdit, "look", "ordinary typing echoes immediately");
    enter();
    ctx.fns.tickEngine();
    assert.deepEqual(observed(), [13, 2, ""]);
  });
}

test("two submissions before a poll each reach LOGIC and leave the next draft intact", () => {
  const { ctx, submit, edit, observed, presentation } = parserGame();
  ctx.fns.onStartRecording({ type: "startRecording", id: 1 });
  edit("open gate");
  submit("open gate");
  edit("");
  edit("look");
  submit("look");
  edit("");
  edit("next");
  presentation.length = 0;
  ctx.fns.tickEngine();
  ctx.fns.postFrame();
  assert.equal(ctx.run.engine!.lastInputLine, "open gate");
  assert.deepEqual(
    presentation.filter((m) => m.type === "inputEdit"),
    [],
    "the widget keeps next",
  );
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.lastInputLine, "look");
  assert.deepEqual(observed(), [0, 2, "next"]);
  assert.deepEqual(
    ctx.run.recording.recording?.tape.operations.map((op) =>
      op[0] === "tick" ? op[1].find((call) => call[0] === "line") : op,
    ),
    [
      ["edit", "open gate"],
      ["line", "open gate"],
      ["edit", "look"],
      ["line", "look"],
      ["edit", "next"],
    ],
  );
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [0, 2, "next"]);
});

test("a retained pause delivers two quick Enter presses on their own drafts once", () => {
  const { ctx, edit, enter, observed } = parserGame();
  edit("open gate");
  enter();
  edit("look");
  enter();
  edit("next");
  ctx.fns.onPause({ type: "pause", paused: true });
  const boot = ctx.fns.historySnapshot();
  assert.ok(boot);
  adoptResumePoint(ctx, boot, { currentFiles: false, paused: true });
  ctx.fns.stepHostTick(100);
  assert.equal(ctx.run.engine!.vars[101], 0);
  ctx.fns.onPause({ type: "pause", paused: false });
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.lastInputLine, "open gate");
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.lastInputLine, "look");
  assert.deepEqual(observed(), [13, 2, "next"]);
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [0, 2, "next"]);
});

test("mapped Enter triggers its controller and a parked have.key receives the next raw Enter", () => {
  const { ctx, edit, enter, observed } = parserGame(`
    set.key(13,0,9);
    if (controller(9)) { increment(v103); wait: if (!have.key()) { goto wait; } assignv(v104,v19); }
  `);
  enter();
  edit("look");
  enter();
  edit("next");
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.awaitingKey, true);
  ctx.fns.stepHostTick(0);
  assert.deepEqual([ctx.run.engine!.vars[103], ctx.run.engine!.vars[104]], [1, 13]);
  assert.deepEqual(observed(), [0, 0, "next"]);
  assert.equal(ctx.run.engine!.awaitingKey, false);
});

test("a room flush discards input from the old room and a fresh game accepts its own draft", () => {
  const { ctx, edit, submit, enter, container, observed } = parserGame(
    "if (isset(f2) && equaln(v0,0)) { new.room(1); }",
  );
  submit("go");
  edit("old");
  enter();
  ctx.fns.tickEngine();
  ctx.fns.tickEngine();
  assert.deepEqual([ctx.run.engine!.vars[0], ctx.run.engine!.inputEdit], [1, ""]);
  enter();
  edit("leaving");
  onWorkerMessage(ctx, { type: "boot", files: Object.fromEntries(container.files), words: [] });
  ctx.fns.stopTimers();
  ctx.fns.tickEngine();
  enter();
  edit("new game");
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [13, 0, "new game"]);
});

test("raw editing keys keep their place among browser drafts and submissions", () => {
  const { ctx, enter, edit, observed } = parserGame();
  ctx.fns.onDirection({ type: "direction", dir: 3 });
  edit("before");
  assert.equal(ctx.run.engine!.inputEdit, "before", "walking does not delay typing");
  enter();
  edit("a");
  ctx.fns.onKey({ type: "key", code: 98 });
  edit("after");
  enter();
  for (let i = 0; i < 4; i++) ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.lastInputLine, "after");
  assert.deepEqual(observed(), [0, 2, ""]);
});

test("raw keys in a native keyboard poll keep their own v19 ordering", () => {
  const { ctx, enter, observed } = parserGame();
  enter();
  ctx.fns.onKey({ type: "key", code: 65 });
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [65, 0, "A"]);
});

test("an Enter dismisses the reply before the following draft and Enter reach the parser", () => {
  const { ctx, submit, enter, edit, observed } = parserGame('if (isset(f2)) { print("Taken"); }');
  submit("first");
  enter();
  edit("second");
  enter();
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.modalKind, "print");
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.modalKind, null);
  ctx.fns.tickEngine();
  assert.equal(ctx.run.engine!.lastInputLine, "second");
  assert.deepEqual(observed(), [13, 2, ""]);
});

test("history replays a draft from its arrival and from a pending anchor, retaining released edit timing", () => {
  const { ctx, control, enter, edit } = parserGame();
  ctx.fns.historyResume();
  enter();
  edit("open gate");
  ctx.fns.historyAnchor("flush");
  ctx.ports.now = () => 200;
  ctx.fns.hostTick();
  ctx.fns.historyEnd("eject");
  const segments = collectSegments(control);
  const recording = validateHistoryRecording({
    version: HISTORY_FORMAT_VERSION,
    profile: ctx.run.engine!.profile.id,
    identity: { project: testProjectId("order"), revision: testRevision("order") },
    resourceSet: segments[0]!.boot.resourceSet,
    segments,
    startedAt: 0,
  });
  const segment = recording.segments[0]!;
  assert.ok(segment.anchors.length);
  for (const options of [{}, { anchor: 0 }]) {
    const drive = replayHistorySegment(segment, options);
    assert.equal(drive.error, null);
    assert.equal(drive.diverged, null);
    const engine = drive.ctx.run.engine!;
    assert.deepEqual([engine.vars[100], engine.vars[101], engine.inputEdit], [13, 0, "open gate"]);
  }
  // Released tapes applied a browser edit immediately, even behind an unconsumed Enter.
  const legacy = replayHistorySegment({
    ...segment,
    anchors: [],
    sync: [],
    events: segment.events.map((event) =>
      event.cause.kind === "edit"
        ? { ...event, cause: { kind: "edit", text: event.cause.text } }
        : event,
    ),
  });
  assert.equal(legacy.error, null);
  const engine = legacy.ctx.run.engine!;
  assert.deepEqual([engine.vars[100], engine.vars[101], engine.inputEdit], [13, 1, ""]);
});

test("restoring a numbered save clears the old command batch and accepts fresh typing", () => {
  const { ctx, control, edit, submit, observed } = parserGame(
    "if (isset(f205)) { reset(f205); restore.game(); }",
  );
  const image = ctx.run.engine!.serialize();
  ctx.run.engine!.flags[205] = 1;
  ctx.fns.tickEngine();
  const list = control.findLast((message) => message.type === "hostRequest");
  assert.ok(list?.type === "hostRequest" && list.op === "saveList");
  ctx.fns.onHostAnswer({
    type: "hostAnswer",
    generation: ctx.run.generation,
    id: list.id,
    response: JSON.stringify([{ slot: 1, image: Buffer.from(image).toString("base64") }]),
  });
  ctx.fns.onKey({ type: "key", code: 13 });
  const read = control.findLast((message) => message.type === "hostRequest");
  assert.ok(read?.type === "hostRequest" && read.op === "restore");
  submit("old command");
  edit("old draft");
  ctx.fns.onHostAnswer({
    type: "hostAnswer",
    generation: ctx.run.generation,
    id: read.id,
    response: Buffer.from(image).toString("base64"),
  });
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [0, 0, ""]);
  edit("fresh");
  assert.deepEqual(observed(), [0, 0, "fresh"]);
});

test("returning to a changed room discards the parser batch captured before re-entry", () => {
  const { ctx, edit, enter, submit, container, observed } = parserGame();
  submit("old room");
  edit("old draft");
  const boot = ctx.fns.historySnapshot();
  assert.ok(boot);
  container.putResource("picture", 0, Uint8Array.of(0xf0, 1, 0xff));
  assert.equal(
    adoptResumePoint(ctx, boot, { currentFiles: true, paused: false, returnToPlay: true }),
    true,
  );
  ctx.fns.tickEngine();
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [0, 0, ""]);
  edit("new room");
  enter();
  ctx.fns.tickEngine();
  assert.deepEqual(observed(), [13, 1, ""]);
});

test("mirroring a delayed draft into the interpreter's narrower row preserves the browser text", () => {
  const { ctx, enter, edit, presentation } = parserGame();
  const draft = "open ".repeat(12);
  enter();
  edit(draft);
  presentation.length = 0;
  ctx.fns.tickEngine();
  ctx.fns.postFrame();
  assert.ok(ctx.run.engine!.inputEdit.length < draft.length);
  assert.deepEqual(
    presentation.filter((message) => message.type === "inputEdit"),
    [],
  );
});
