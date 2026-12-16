import assert from "node:assert/strict";
import { test } from "node:test";
import { newProjectAdmissionState } from "../src/worker/projectAdmissionState.ts";
import { adoptResumePoint } from "../src/worker/resumePoint.ts";
import { submitBrowserLine } from "../src/worker/workerProtocol.ts";
import { validateRecordedReplay } from "../../src/agent/recordedReplay.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import {
  HISTORY_FORMAT_VERSION,
  validateHistoryBoot,
  validateHistoryRecording,
} from "../../src/agent/history.ts";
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
  let now = 0;
  ctx.ports.now = () => now;
  const poll = () => {
    now += 200;
    ctx.fns.hostTick();
  };
  const answer = (op: string, response: string) => {
    const request = control.findLast((m) => m.type === "hostRequest");
    assert.ok(request?.type === "hostRequest" && request.op === op);
    onWorkerMessage(ctx, {
      type: "hostAnswer",
      generation: ctx.run.generation,
      id: request.id,
      response,
    });
  };
  return { ctx, control, presentation, edit, submit, enter, observed, container, poll, answer };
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

for (const modal of ["print", "quit", "save", "restore"] as const) {
  test(`a queued command waits for the player's choice in a ${modal} dialog`, () => {
    const action = {
      print: 'print("Taken")',
      quit: "quit(0)",
      save: "save.game()",
      restore: "restore.game()",
    }[modal];
    const { ctx, control, edit, enter, presentation, poll, answer } = parserGame(
      `if (isset(f2) && equaln(v101,1)) { ${action}; }`,
    );
    const engine = ctx.run.engine!;
    const image = Buffer.from(engine.serialize()).toString("base64");
    ctx.fns.historyResume();
    edit("first");
    enter();
    edit("look");
    enter();
    poll();
    if (modal === "save" || modal === "restore") {
      answer("saveList", JSON.stringify([{ slot: 1, image }]));
      assert.equal(engine.awaitingKey, true);
    }
    poll();
    assert.equal(engine.modalKind, modal === "quit" ? "print" : modal);
    if (modal === "save") assert.match(engine.textRow(18), /ENTER: accept/);
    assert.ok(!presentation.some((m) => m.type === "quit"));
    assert.ok(
      !control.some(
        (m) => m.type === "hostRequest" && (m.op === "restore" || m.op === "saveDescription"),
      ),
    );
    if (modal === "restore") {
      enter();
      answer("restore", image);
    } else {
      ctx.fns.onKey({ type: "key", code: modal === "print" ? 13 : 27 });
    }
    poll();
    poll();
    assert.equal(engine.modalKind, null);
    assert.equal(engine.lastInputLine, modal === "restore" ? "" : "look");
    ctx.fns.historyEnd("eject");
    const [segment] = collectSegments(control);
    assert.ok(segment);
    const replay = replayHistorySegment(segment);
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
    assert.equal(replay.incompatible, null);
    assert.equal(replay.ctx.run.engine!.lastInputLine, engine.lastInputLine);
  });
}

for (const [choice, pending] of [
  ["Enter", "draft"],
  ["Enter", "line"],
  ["Enter", "line during prompt"],
  ["f16", "line and key"],
  ["decline", "draft"],
  ["decline", "line"],
] as const) {
  const outcome = choice === "decline" ? "declining restart keeps" : `restart via ${choice} drops`;
  test(`${outcome} the pending ${pending}, live and in History`, () => {
    const { ctx, container, control, presentation, edit, submit, enter, poll } = parserGame(`
      if (said(10)) { ${choice === "f16" ? "set(f16);" : ""} restart.game(); }
      if (said(11)) { display(10,0,"Look ran"); }
      if (said(12)) { display(11,0,"Fresh input"); }
    `);
    onWorkerMessage(ctx, {
      type: "boot",
      files: Object.fromEntries(container.files),
      words: [
        ["restart", 10],
        ["look", 11],
        ["fresh", 12],
      ],
    });
    ctx.fns.stopTimers();
    poll();
    const engine = ctx.run.engine!;
    const link = { sendInput: submit, sendEdit: edit };
    submitBrowserLine(link, "restart");
    if (pending !== "line during prompt") {
      edit("look");
      if (pending !== "draft") submitBrowserLine(link, "look");
      if (pending === "line and key") ctx.fns.onKey({ type: "key", code: 65 });
    }
    poll();
    if (choice !== "f16") {
      assert.equal(engine.hostInteraction?.kind, "confirm");
      presentation.length = 0;
      if (pending === "line during prompt") submitBrowserLine(link, "look");
      if (choice === "Enter") enter();
      else ctx.fns.onKey({ type: "key", code: 27 });
    }
    poll();
    poll();
    const expectedDraft = choice === "decline" && pending === "draft" ? "look" : "";
    const expectedLook = choice === "decline" && pending === "line";
    const check = (run: typeof engine) => {
      assert.equal(run.runResetSerial, choice === "decline" ? 0 : 1);
      assert.equal(run.inputEdit, expectedDraft);
      assert.equal(run.textRow(10).includes("Look ran"), expectedLook);
    };
    check(engine);
    if (pending === "draft" && choice === "Enter")
      assert.equal(presentation.findLast((m) => m.type === "inputEdit")?.text, "");
    ctx.fns.historyEnd("eject");
    const [segment] = collectSegments(control);
    assert.ok(segment);
    const replay = replayHistorySegment(segment);
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
    assert.equal(replay.incompatible, null);
    check(replay.ctx.run.engine!);
    if (pending === "line during prompt") {
      // Released workers buffered this line immediately, even during the prompt.
      const legacy = structuredClone(segment);
      const look = legacy.events.find((e) => e.cause.kind === "input" && e.cause.text === "look");
      assert.ok(look?.cause.kind === "input" && look.cause.deferred);
      delete look.cause.deferred;
      const released = replayHistorySegment(legacy);
      assert.equal(released.error, null);
      assert.equal(released.diverged, null);
      assert.match(released.ctx.run.engine!.textRow(10), /Look ran/);
    }
    submitBrowserLine(link, "fresh");
    poll();
    assert.match(engine.textRow(11), /Fresh input/);
  });
}

test("keys queued before restart leave the new game's restore slot for the player to choose", () => {
  const { ctx, control, edit, enter, submit, poll, answer } = parserGame(`
    if (isset(f6)) { restore.game(); }
    if (isset(f2)) { set(f16); restart.game(); }
  `);
  const image = Buffer.from(ctx.run.engine!.serialize()).toString("base64");
  submit("restart");
  edit("look");
  enter();
  ctx.fns.onKey({ type: "key", code: 0x5000 });
  poll();
  answer(
    "saveList",
    JSON.stringify([
      { slot: 1, image },
      { slot: 2, image },
    ]),
  );
  poll();
  assert.ok(!control.some((m) => m.type === "hostRequest" && m.op === "restore"));
  enter();
  const read = control.findLast((m) => m.type === "hostRequest");
  assert.ok(read?.type === "hostRequest" && read.op === "restore");
  assert.equal(read.context["slot"], 1);
  answer("restore", image);
  assert.equal(ctx.run.engine!.modalKind, null);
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

test("restoring an earlier room abandons the interrupted sentence observation", () => {
  const { ctx, control, container, submit, enter, answer } = parserGame(`
    if (said(100)) { new.room(1); }
    if (equaln(v0,1) && isset(f2)) { restore.game(); }
  `);
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(container.files),
    words: [
      ["go", 100],
      ["restore", 101],
      ["look", 102],
    ],
  });
  ctx.fns.stopTimers();
  const engine = ctx.run.engine!;
  ctx.run.projectAdmission = newProjectAdmissionState("test", engine);
  onWorkerMessage(ctx, { type: "observeSentences", enabled: true });
  ctx.fns.tickEngine();
  const image = Buffer.from(engine.serialize()).toString("base64");
  submit("go");
  ctx.fns.tickEngine();
  assert.equal(engine.vars[0], 1);
  submit("restore");
  ctx.fns.tickEngine();
  answer("saveList", JSON.stringify([{ slot: 1, image }]));
  enter();
  assert.equal(ctx.run.input.sentence?.text, "restore");
  answer("restore", image);
  assert.equal(engine.vars[0], 0);
  submit("look");
  ctx.fns.tickEngine();
  assert.deepEqual(
    control.filter((m) => m.type === "missedSentence").map((m) => [m.text, m.room]),
    [["look", 0]],
  );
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

test("the browser receives echo.line for the last submitted command and keeps subsequent typing", () => {
  const { ctx, edit, submit, observed, presentation } = parserGame(
    "if (isset(f2)) { echo.line(); }",
  );
  const link = { sendInput: submit, sendEdit: edit };
  const cycle = () => {
    ctx.fns.tickEngine();
    ctx.fns.postFrame();
  };
  for (const command of ["first", "second"]) {
    edit(command);
    submitBrowserLine(link, command);
  }
  presentation.length = 0;
  cycle();
  assert.equal(ctx.run.engine!.lastInputLine, "first");
  assert.deepEqual(
    presentation.filter((m) => m.type === "inputEdit"),
    [],
  );
  cycle();
  assert.deepEqual(observed(), [0, 2, "second"]);
  assert.deepEqual(
    presentation.filter((m) => m.type === "inputEdit").map((m) => m.text),
    ["second"],
  );
  submitBrowserLine(link, "second");
  edit("third");
  submitBrowserLine(link, "third");
  edit("next");
  cycle();
  cycle();
  assert.deepEqual(observed(), [0, 4, "next"]);
  assert.equal(ctx.run.engine!.lastInputLine, "third");
});

for (const key of [65, 13]) {
  test(`a raw key (${key}) during a numbered read stays out of the restored game and its history`, () => {
    const { ctx, control, edit, observed, poll, answer } = parserGame(
      "if (isset(f205)) { reset(f205); restore.game(); }",
    );
    const image = Buffer.from(ctx.run.engine!.serialize()).toString("base64");
    ctx.run.engine!.flags[205] = 1;
    ctx.fns.historyResume();
    poll();
    answer("saveList", JSON.stringify([{ slot: 1, image }]));
    ctx.fns.onKey({ type: "key", code: 13 });
    ctx.fns.onKey({ type: "key", code: key });
    answer("restore", image);
    poll();
    assert.deepEqual(observed(), [0, 0, ""]);
    ctx.fns.historyEnd("eject");
    const [segment] = collectSegments(control);
    assert.ok(segment);
    const [saved] = validateHistoryRecording({
      version: HISTORY_FORMAT_VERSION,
      profile: ctx.run.engine!.profile.id,
      startedAt: 0,
      identity: { project: testProjectId("restore"), revision: testRevision("restore") },
      resourceSet: segment.boot.resourceSet,
      segments: [segment],
    }).segments;
    assert.ok(saved);
    const replay = replayHistorySegment(saved);
    assert.equal(replay.error, null);
    assert.equal(replay.diverged, null);
    assert.equal(replay.ctx.run.engine!.vars[100], 0);
    assert.equal(replay.ctx.run.engine!.inputEdit, "");
    // A restore from a released recorder kept its pending raw-only poll.
    const released = structuredClone(saved);
    const restore = released.events.find(
      (e) => e.cause.kind === "answer" && e.cause.op === "restore",
    );
    assert.ok(restore?.cause.kind === "answer" && restore.cause.clearsInput);
    delete restore.cause.clearsInput;
    const legacy = replayHistorySegment(released);
    assert.equal(legacy.error, null);
    assert.equal(legacy.ctx.run.engine!.vars[100], key);
    assert.equal(legacy.ctx.run.engine!.inputEdit, key === 65 ? "A" : "");
    edit("fresh");
    assert.deepEqual(observed(), [0, 0, "fresh"]);
  });
}

test("a 1025-character paste can be retained before Enter and restored after submission", () => {
  const { ctx, control, enter, edit, submit } = parserGame();
  ctx.fns.historyResume();
  ctx.fns.onStartRecording({ type: "startRecording", id: 1 });
  const start = ctx.run.engine!.captureReplayState();
  const pasted = "x".repeat(1025);
  enter();
  edit(pasted);
  const pending = ctx.fns.historySnapshot();
  assert.ok(pending);
  const retained = parserGame();
  retained.ctx.fns.onHistoryViewRestore({
    type: "historyViewRestore",
    id: 2,
    boot: pending,
    from: null,
  });
  const reply = retained.control.findLast((m) => m.type === "historyViewRestored");
  assert.ok(reply?.type === "historyViewRestored" && reply.ok, reply?.message);
  assert.equal(
    retained.presentation.findLast((m) => m.type === "inputEdit")?.text,
    pasted.slice(0, 1024),
  );
  submitBrowserLine({ sendEdit: edit, sendInput: submit }, pasted);
  const queued = ctx.fns.historySnapshot();
  assert.ok(queued);
  validateHistoryBoot(queued);
  let now = 0;
  ctx.ports.now = () => now;
  for (let i = 0; i < 2; i++) {
    now += 200;
    ctx.fns.hostTick();
  }
  assert.equal(ctx.run.engine!.vars[101], 1);
  const accepted = ctx.run.engine!.lastInputLine;
  assert.equal(accepted, pasted.slice(0, 1024));
  edit(pasted);
  const tape = validateRecordedReplay({
    state: start,
    operations: ctx.run.recording.recording!.tape.operations,
  });
  assert.ok(tape.operations.some((op) => op[0] === "edit" && op[1] === accepted));
  const after = ctx.fns.historySnapshot();
  assert.ok(after);
  adoptResumePoint(ctx, validateHistoryBoot(after), { currentFiles: false, paused: true });
  assert.equal(ctx.run.engine!.lastInputLine, accepted);
  const [segment] = collectSegments(control);
  const history = validateHistoryRecording({
    version: HISTORY_FORMAT_VERSION,
    profile: ctx.run.engine!.profile.id,
    startedAt: 0,
    identity: { project: testProjectId("paste"), revision: testRevision("paste") },
    resourceSet: segment!.boot.resourceSet,
    segments: [segment],
  });
  const replay = replayHistorySegment(history.segments[0]!);
  assert.equal(replay.error, null);
  assert.equal(replay.diverged, null);
  assert.equal(replay.ctx.run.engine!.lastInputLine, accepted);
});
