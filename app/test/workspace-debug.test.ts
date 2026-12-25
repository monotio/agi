import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createWorkspaceDebug, runningPosition } from "../src/studio/workspace/workspaceDebug.ts";
import { createExecutionDebugLink } from "../src/engine/executionDebugLink.ts";
import {
  compileProjectDocuments,
  readProjectDocuments,
} from "../../src/authoring/projectDocuments.ts";
import { buildLogicResource } from "../../src/logic/resource.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { ProjectModel } from "../../src/authoring/projectModel.ts";
import { createContainer } from "../../src/container/container.ts";
import {
  createDebugBreakpointPlan,
  type DebugBreakpointSpec,
} from "../../src/runtime/debugBreakpoints.ts";
import { sha256Hex } from "../../src/crypto.ts";
import type {
  DebugStopReason,
  WorkerQueryFn,
  WorkerQueryType,
  WorkerControl,
} from "../src/worker/workerProtocol.ts";

function setup({
  leaveDuringAttach = false,
  waits = () => false,
  files = Object.fromEntries(createContainer().files),
  documents = { "logic:0": "// inspect\nassignn(v40, 1);\nreturn;" },
}: {
  leaveDuringAttach?: boolean;
  waits?: () => boolean;
  files?: Readonly<Record<string, Uint8Array>>;
  documents?: Readonly<Record<string, string>>;
} = {}) {
  let creating = true;
  const compiled = compileProjectDocuments({
    files,
    documents: { ...readProjectDocuments({ files, profileId: "2.936" }).documents, ...documents },
    profileId: "2.936",
  });
  const model = new ProjectModel({
    documents: compiled.documents(),
    digest: sha256Hex,
    build: compiled,
  });
  let plan = createDebugBreakpointPlan({ build: compiled.build });
  const requests: { type: WorkerQueryType; extra: Record<string, unknown> }[] = [];
  let attached = false;
  const link = createExecutionDebugLink((async (type, extra) => {
    requests.push({ type, extra: structuredClone(extra ?? {}) });
    if (type === "debugDetach") {
      attached = false;
      // The worker lets go as it reads the request; the page hears of it later.
      await setImmediate();
      link.handle({ type: "debugDetached", epoch: 1 } as Extract<
        WorkerControl,
        { type: "debugDetached" }
      >);
    }
    if (type === "debugAttach") {
      attached = true;
      if (leaveDuringAttach) creating = false;
      plan = createDebugBreakpointPlan({ build: compiled.build });
      return { epoch: 1, buildId: compiled.build.identity.buildId };
    }
    if (type === "debugConfigure") {
      if (!attached) throw new Error("the debugger is not attached");
      plan.configure({
        revision: extra!["revision"] as number,
        breakpoints: extra!["breakpoints"] as readonly DebugBreakpointSpec[],
      });
      return { breakpoints: plan.status() };
    }
    return {};
  }) as WorkerQueryFn);
  const debug = createWorkspaceDebug({
    link,
    snapshot: () => model.capture(),
    profile: () => "2.936",
    reveal: () => {},
    stopped: () => {},
    current: () => creating,
    waits,
  });
  return { debug, requests, compiled, link };
}
test("workspace breakpoint configuration crosses the real structured-clone boundary", async () => {
  const h = setup();
  await h.debug.toggle(0, 2);
  await h.debug.start();
  const configured = h.requests.find((request) => request.type === "debugConfigure");
  assert.deepEqual(configured?.extra["breakpoints"], [
    { id: "0:2", enabled: true, logic: 0, line: 2, mode: "statement" },
  ]);
  h.debug.dispose();
});
test("stopped source positions use only the captured build and its authored offset", async () => {
  const h = setup();
  assert.deepEqual(runningPosition(h.compiled.build, 0, 0, "action"), { logic: 0, line: 2 });
  assert.equal(runningPosition(h.compiled.build, 5, 0), null);
  await h.debug.toggle(0, 2);
  h.link.handle({
    type: "debugStopped",
    epoch: 1,
    buildId: "another build",
    reasons: [] as readonly DebugStopReason[],
    location: { logic: 0, pc: 0, kind: "action" },
  } as Extract<WorkerControl, { type: "debugStopped" }>);
  assert.equal(h.debug.position.value, null);
  assert.deepEqual(h.debug.usedValues.value, []);
  h.debug.dispose();
});

test("leaving Create during attach detaches the late MAIN session", async () => {
  const h = setup({ leaveDuringAttach: true });
  await h.debug.toggle(0, 2);
  assert.equal(h.debug.state.epoch, 0);
  assert.equal(
    h.requests.some((request) => request.type === "debugDetach"),
    true,
  );
  assert.equal(
    h.requests.some((request) => request.type === "debugConfigure"),
    false,
  );
  h.debug.dispose();
});

test("stepping stays active until a stop, continue or detach", async () => {
  const h = setup();
  await h.debug.toggle(0, 2);
  const stop = {
    type: "debugStopped",
    epoch: 1,
    stopId: 1,
    buildId: h.compiled.build.identity.buildId,
    reasons: [] as readonly DebugStopReason[],
    location: { logic: 0, pc: 0, kind: "action" },
  } as Extract<WorkerControl, { type: "debugStopped" }>;
  h.link.handle(stop);
  await h.debug.resume("over");
  assert.equal(h.link.stopped.value, null);
  assert.equal(h.debug.state.stepping, true);
  h.link.handle(stop);
  assert.equal(h.debug.state.stepping, false);
  await h.debug.resume("into");
  h.link.handle({ type: "debugDetached", epoch: 1 } as Extract<
    WorkerControl,
    { type: "debugDetached" }
  >);
  assert.equal(h.debug.state.stepping, false);
  h.link.handle(stop);
  await h.debug.resume("out");
  h.link.handle(stop);
  await h.debug.resume("continue");
  assert.equal(h.debug.state.stepping, false);
  h.debug.dispose();
});

test("disabling breakpoints preserves their locations and disables the worker plans", async () => {
  const h = setup();
  await h.debug.toggle(0, 2);
  await h.debug.start();
  await h.debug.setDisabled(true);
  assert.equal(h.debug.state.breakpointsDisabled, true);
  assert.equal(h.debug.state.breakpoints[0]?.enabled, true);
  assert.deepEqual(h.requests.findLast((r) => r.type === "debugConfigure")?.extra["breakpoints"], [
    { id: "0:2", enabled: false, logic: 0, line: 2, mode: "statement" },
  ]);
  await h.debug.setDisabled(false);
  await setImmediate();
  assert.equal(
    (
      h.requests.findLast((r) => r.type === "debugConfigure")?.extra["breakpoints"] as {
        enabled: boolean;
      }[]
    )[0]?.enabled,
    true,
  );
  h.debug.dispose();
});

test("a breakpoint works in a game with many words and a LOGIC it lists but lacks", async () => {
  const container = createContainer();
  // if (said(<word 300>)) { set(f40); } return;
  const code = Uint8Array.of(0xff, 0x0e, 1, 0x2c, 1, 0xff, 2, 0, 0x0c, 40, 0);
  container.putResource("logic", 1, buildLogicResource(code, []));
  container.putFile("WORDS.TOK", buildWordsTok([{ word: "lantern", id: 300 }]));
  const files = Object.fromEntries(container.files);
  // LOGIC 141 points past the end of VOL.0.
  files["LOGDIR"] = files["LOGDIR"]!.slice();
  files["LOGDIR"].set([0x01, 0xff, 0xff], 141 * 3);
  const h = setup({ files, documents: { "logic:0": "return;\n" } });
  await h.debug.toggle(0, 1);
  assert.equal(h.debug.state.error, "");
  assert.equal(h.debug.state.epoch, 1);
  h.link.handle({
    type: "debugStopped",
    epoch: 1,
    stopId: 1,
    buildId: h.compiled.build.identity.buildId,
    reasons: [] as readonly DebugStopReason[],
    location: { logic: 1, pc: 0, kind: "action" },
  } as Extract<WorkerControl, { type: "debugStopped" }>);
  assert.deepEqual(h.debug.usedValues.value, [{ kind: "flag", slot: 40, names: "" }]);
  assert.match(h.debug.status.value, /^Paused at LOGIC 1, line 1$/);
  h.debug.dispose();
});

test("a new breakpoint works in the running game, and removing the last one lets go of it", async () => {
  const h = setup();
  const sent = () => h.requests.map((request) => request.type);
  await h.debug.run(() => h.debug.toggle(0, 2));
  await h.debug.run(() => h.debug.toggle(0, 3));
  await h.debug.start();
  assert.equal(sent().filter((type) => type === "debugAttach").length, 1, "one run is read once");
  assert.deepEqual(
    (h.requests.at(-1)!.extra["breakpoints"] as { line: number }[]).map((point) => point.line),
    [2, 3],
    "a breakpoint set while the game is read is not lost",
  );
  await h.debug.run(() => h.debug.toggle(0, 2));
  assert.equal(h.debug.state.epoch, 1);
  await h.debug.run(() => h.debug.toggle(0, 3));
  assert.equal(sent().at(-1), "debugDetach");
  h.debug.dispose();
});

for (const [how, leaves, lastRequest] of [
  ["removing the last breakpoint", (debug) => debug.toggle(0, 2), "debugDetach"],
  ["turning breakpoints off", (debug) => debug.setDisabled(true), "debugDetach"],
  ["setting another breakpoint", (debug) => debug.toggle(0, 3), "debugResume"],
] as [string, (debug: ReturnType<typeof setup>["debug"]) => Promise<void>, WorkerQueryType][])
  test(`Continue after ${how} ${lastRequest === "debugDetach" ? "records play in History again" : "keeps the breakpoints"}`, async () => {
    const h = setup();
    await h.debug.toggle(0, 2);
    h.link.handle({
      type: "debugStopped",
      epoch: 1,
      stopId: 1,
      buildId: h.compiled.build.identity.buildId,
      reasons: [{ kind: "breakpoint", id: "0:2", hitCount: 1 }],
      location: { logic: 0, pc: 0, kind: "action" },
    } as unknown as Extract<WorkerControl, { type: "debugStopped" }>);
    await h.debug.run(() => leaves(h.debug));
    assert.equal(h.requests.at(-1)?.type, "debugConfigure", "the game stays paused");
    await h.debug.run(() => h.debug.resume("continue"));
    // The worker records no play while the debugger holds the game.
    assert.equal(h.requests.at(-1)?.type, lastRequest);
    assert.equal(h.debug.state.error, "");
    h.debug.dispose();
  });

test("breakpoint changes made faster than the game answers all count, in their order", async () => {
  const h = setup();
  const lines = () => h.debug.state.breakpoints.map((point) => point.line);
  const change = (line: number) => h.debug.toggle(0, line);
  await change(2);
  assert.equal(h.debug.state.epoch, 1);
  // Clear it and set it again, then set one more, before the game has answered the first.
  const changes = [change(2), change(2), change(3)];
  assert.deepEqual(lines(), [2, 3], "every dot shows at once");
  // A step pressed meanwhile runs, and a held key does not pile up more behind it.
  let steps = 0;
  const step = async () => {
    steps++;
    await setImmediate();
  };
  await Promise.all([h.debug.run(step), h.debug.run(step), h.debug.run(step)]);
  assert.equal(steps, 1);
  await Promise.all(changes);
  assert.deepEqual(lines(), [2, 3]);
  assert.deepEqual(
    (h.requests.at(-1)!.extra["breakpoints"] as { line: number }[]).map((point) => point.line),
    [2, 3],
    "the game has them all, in their order",
  );
  h.debug.dispose();
});

test("a breakpoint set while the game lets go of the last one is kept and stops it", async () => {
  const h = setup();
  await h.debug.toggle(0, 2);
  const cleared = h.debug.toggle(0, 2);
  while (h.requests.at(-1)?.type !== "debugDetach") await setImmediate();
  await Promise.all([cleared, h.debug.toggle(0, 2)]);
  assert.equal(h.debug.state.error, "");
  assert.deepEqual(
    h.debug.state.breakpoints.map((point) => point.line),
    [2],
  );
  assert.equal(h.requests.at(-1)?.type, "debugConfigure");
  assert.deepEqual(
    (h.requests.at(-1)!.extra["breakpoints"] as { line: number }[]).map((point) => point.line),
    [2],
  );
  h.debug.dispose();
});

test("a breakpoint in a LOGIC with a waiting edit waits for the Update that brings its lines", async () => {
  let waiting = true;
  const h = setup({ waits: () => waiting });
  await h.debug.run(() => h.debug.toggle(0, 2));
  assert.equal(h.requests.length, 0);
  h.debug.refresh();
  await setImmediate();
  assert.equal(h.requests.length, 0);
  // An Update that keeps the moment starts no new run, and still brings the breakpoint.
  waiting = false;
  h.debug.refresh();
  await setImmediate();
  assert.equal(h.requests.at(-1)?.type, "debugConfigure");
  h.debug.dispose();
});

test("a breakpoint on a line just typed stays there while the game still runs the old text", async () => {
  let waiting = true;
  const h = setup({ waits: () => waiting });
  // Line 1 is a comment in the running LOGIC. In the editor it holds a statement by now.
  await h.debug.toggle(0, 1);
  const lines = () => h.debug.state.breakpoints.map((point) => point.line);
  // Update and restart arms the run while the edit is still on its way.
  await h.debug.start();
  assert.equal(h.requests.at(-1)?.type, "debugConfigure");
  assert.deepEqual(lines(), [1]);
  // Once the game has the text on the screen, the dot stands where it stops.
  waiting = false;
  await h.debug.toggle(0, 3);
  assert.deepEqual(lines(), [2, 3]);
  h.debug.dispose();
});

test("a breakpoint stands on a line where the game stops, wherever the cursor was", async () => {
  const source = [
    "// inspect", // 1
    "assignn(v40, 1); increment(v41); // twice", // 2
    "if (isset(f40) &&", // 3
    "    isset(f41)) {", // 4
    "  // both", // 5
    "", // 6
    "  increment(v42);", // 7
    "}", // 8
    "return;", // 9
    "// the end", // 10
  ];
  const place = async (line: number, column?: number) => {
    const h = setup({ documents: { "logic:0": source.join("\n") } });
    await h.debug.start();
    await h.debug.run(() => h.debug.toggle(0, line, column));
    assert.equal(h.debug.state.error, "");
    const { breakpoints, statuses } = h.debug.state;
    h.debug.dispose();
    assert.deepEqual(
      statuses.map(({ id, binding }) => [id, binding.bound]),
      [[breakpoints[0]!.id, true]],
    );
    const { line: at, column: kept } = breakpoints[0]!;
    return kept === undefined ? at : `${at}:${kept}`;
  };
  assert.equal(await place(2, 20), "2:20", "the statement at the cursor");
  assert.equal(await place(2, source[1]!.length + 1), 2, "the end of the line");
  assert.equal(await place(2, source[1]!.indexOf("twice") + 1), 2, "a comment behind the code");
  assert.equal(await place(1), 2, "a comment above the code");
  assert.equal(await place(4, 6), 3, "the if that a line of its condition belongs to");
  assert.equal(await place(5, 3), 7, "a comment and an empty line");
  assert.equal(await place(8), 9, "a closing bracket");
  assert.equal(await place(10), 9, "after the last instruction");
});
