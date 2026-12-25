import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkerContext } from "../src/worker/context.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { prepareRoomLaunch } from "../src/worker/roomLaunch.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import {
  compileProjectDocuments,
  type ProjectDocumentsCompile,
} from "../../src/authoring/projectDocuments.ts";
import { createContainer } from "../../src/container/container.ts";
import { assembleLogic } from "../../src/logic/assembler.ts";
import { buildWordsTok } from "../../src/logic/words.ts";
import { derivedLogicSource } from "../src/studio/logic/logicWorkspace.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { projectDocumentId } from "../../src/authoring/projectContent.ts";
import { sha256Hex } from "../../src/crypto.ts";
import type {
  PreviewUpdateOutcome,
  WorkerControl,
  WorkerInbound,
  WorkerQueryFn,
} from "../src/worker/workerProtocol.ts";

async function main(native: Readonly<Record<string, Uint8Array>> = {}) {
  const messages: WorkerControl[] = [];
  const ctx = createWorkerContext({
    control: (m) => messages.push(m),
    presentation: () => {},
    now: () => 0,
  });
  ctx.host = createEngineHost(ctx);
  const documents = {
    "logic:0": "load.pic(0); draw.pic(0); show.pic(); call(1); return;",
    "picture:0": "vis 0\nfill 1,1\nend\n",
    "logic:1": "assignn(v40, 1);\ncall(2);\nassignn(v41, 2);\nreturn;",
    "logic:2": "assignn(v42, 3);\nreturn;",
  };
  const build = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents: { ...documents, ...native },
    profileId: "2.936",
  });
  const send = (msg: WorkerInbound) => onWorkerMessage(ctx, msg);
  send({
    type: "boot",
    files: Object.fromEntries(build.files()),
    words: [],
    projectMode: "create",
    projectDocuments: writeProjectWorkspace({ ...documents, ...native }),
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const engine = ctx.run.engine!;
  assert.equal(engine.executionStopInfo, null);
  assert.equal(ctx.debuggerLoader.installed, false);
  const boot = messages.find((m) => m.type === "booted");
  assert.ok(boot?.type === "booted" && boot.projectAdmission);
  send({
    type: "debugAttach",
    id: 1,
    sources: Object.fromEntries(
      Object.entries(documents)
        .filter(([key]) => key.startsWith("logic:") && !native[key])
        .map(([key, source]) => [key.slice(6), source]),
    ),
  });
  await ctx.debuggerLoader.loading;
  assert.equal(ctx.run.engine, engine);
  assert.equal(engine.executionStopInfo, null);
  function last<T extends WorkerControl["type"]>(type: T): Extract<WorkerControl, { type: T }> {
    const found = messages.findLast((m) => m.type === type);
    assert.ok(found, `expected ${type}`);
    return found as Extract<WorkerControl, { type: T }>;
  }
  return { ctx, engine, documents, build, send, last, grant: boot.projectAdmission };
}

test("MAIN attaches while running, steps calls, edits values and detaches into normal play", async () => {
  const h = await main();
  const epoch = h.last("debugAttached").epoch;
  h.send({
    type: "debugConfigure",
    id: 2,
    epoch,
    revision: 1,
    breakpoints: [{ id: "call", enabled: true, logic: 1, line: 2, mode: "statement" }],
  });
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  assert.equal(h.last("debugStopped").location?.logic, 1);
  assert.equal(h.engine.vars[42], 0);
  assert.equal(h.last("debugStopped").previousLocation?.logic, 1);
  assert.equal(h.last("debugStopped").previousLocation?.pc, 0);
  h.send({
    type: "debugResume",
    id: 3,
    epoch,
    stopId: h.last("debugStopped").stopId,
    action: "into",
  });
  assert.equal(h.last("debugStopped").location?.logic, 2);
  h.send({
    type: "debugResume",
    id: 4,
    epoch,
    stopId: h.last("debugStopped").stopId,
    action: "out",
  });
  assert.equal(h.last("debugStopped").location?.logic, 1);
  assert.equal(h.engine.vars[42], 3);
  h.send({
    type: "debugResume",
    id: 5,
    epoch,
    stopId: h.last("debugStopped").stopId,
    action: "over",
  });
  assert.equal(h.engine.vars[41], 2);
  h.send({
    type: "debugSetValues",
    id: 6,
    epoch,
    stopId: h.last("debugStopped").stopId,
    vars: [[50, 77]],
    flags: [[50, 1]],
  });
  assert.equal(h.last("debugStopped").state.vars[50], 77);
  assert.equal(h.engine.flags[50], 1);
  h.send({ type: "debugDetach", id: 7, epoch });
  assert.equal(h.engine.executionStopInfo, null);
  assert.equal(h.ctx.run.engine, h.engine);
  const cycles = h.ctx.run.cycle.cycleCount;
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  assert.ok(h.ctx.run.cycle.cycleCount > cycles);
});

test("a breakpoint stops in a LOGIC that is still original bytes, at the line its editor shows", async () => {
  const words: [string, number][] = [["lantern", 300]];
  const native = assembleLogic(
    'if (said("lantern")) {\n  set(f40);\n}\nassignn(v41, 2);\nreturn;',
    {
      dictionary: new Map(words),
    },
  ).payload;
  const h = await main({
    "logic:1": native,
    words: buildWordsTok(words.map(([word, id]) => ({ word, id }))),
  });
  const shown = derivedLogicSource(native, "2.936", words).source.split("\n");
  const line = shown.indexOf("assignn(v41, 2);") + 1;
  assert.ok(line > 0, shown.join("\n"));
  h.send({
    type: "debugConfigure",
    id: 2,
    epoch: h.last("debugAttached").epoch,
    revision: 1,
    breakpoints: [{ id: "native", enabled: true, logic: 1, line, mode: "statement" }],
  });
  const [point] = h.last("debugConfigured").breakpoints;
  assert.ok(point?.binding.bound, JSON.stringify(point));
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  const stop = h.last("debugStopped");
  assert.deepEqual(stop.reasons, [{ kind: "breakpoint", id: "native", hitCount: 1 }]);
  assert.equal(stop.location?.logic, 1);
  assert.equal(h.engine.vars[41], 0, "the game stands before the statement");
});

test("MAIN live admission keeps the stopped build, then rebinds debugging to the admitted source", async () => {
  const h = await main();
  const attached = h.last("debugAttached");
  h.send({
    type: "debugConfigure",
    id: 2,
    epoch: attached.epoch,
    revision: 1,
    breakpoints: [{ id: "call", enabled: true, logic: 1, line: 2, mode: "statement" }],
  });
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  const documents = {
    ...h.documents,
    "logic:1": h.documents["logic:1"].replace("v41, 2", "v41, 9"),
  };
  const build = compileProjectDocuments({
    files: Object.fromEntries(h.build.files()),
    documents,
    profileId: "2.936",
  });
  const update = (id: number) =>
    h.send({
      type: "previewUpdate",
      id,
      runToken: h.grant.runToken,
      expected: h.grant.identity,
      candidate: {
        files: Object.fromEntries(build.files()),
        sources: Object.fromEntries(
          Object.entries(documents)
            .filter(([key]) => key.startsWith("logic:"))
            .map(([key, source]) => [key.slice(6), source]),
        ),
        sourceBindings: {},
        buildId: build.build.identity.buildId,
        revision: build.build.identity.revision,
        documents: writeProjectWorkspace(documents),
        documentId: projectDocumentId(documents, sha256Hex),
        origins: [],
      },
    });
  update(3);
  assert.equal(h.last("previewUpdateResult").status, "deferred");
  assert.equal(h.ctx.run.debugger.buildId, attached.buildId);
  h.send({
    type: "debugResume",
    id: 4,
    epoch: attached.epoch,
    stopId: h.last("debugStopped").stopId,
    action: "continue",
  });
  update(5);
  assert.equal(h.last("previewUpdateResult").status, "committed");
  assert.equal(h.ctx.run.debugger.buildId, build.build.identity.buildId);
  assert.equal(h.last("debugSessionReset").buildId, build.build.identity.buildId);
  assert.equal(h.ctx.run.projectAdmission?.runToken, h.grant.runToken);
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  assert.equal(h.last("debugStopped").buildId, build.build.identity.buildId);
});

function admissionFor(h: Awaited<ReturnType<typeof main>>) {
  let id = 100;
  return createMainProjectAdmission({
    ...h.grant,
    current: () => true,
    query: (async (type, extra) => {
      h.send({ type, id: ++id, ...extra } as WorkerInbound);
      return h.last("previewUpdateResult");
    }) as WorkerQueryFn,
  });
}
const UPDATES = [
  ["Update", (a, b) => a.admit(b, [], undefined, { room: 0 })],
  ["a changed number", (a, b) => a.admit(b, [], "keep")],
  ["a change from the Agent", (a, b) => a.admit(b, [])],
  ["Update and re-enter the room", (a, b) => a.reenter(b, [])],
  ["Update and restart the room", (a, b) => a.reenter(b, [], { room: 0 })],
  ["Update and restart the game", (a, b) => a.restart(b, [])],
] as [
  string,
  (
    admission: ReturnType<typeof createMainProjectAdmission>,
    build: ProjectDocumentsCompile,
  ) => Promise<PreviewUpdateOutcome>,
][];

for (const [way, update] of UPDATES)
  test(`breakpoints in an edited LOGIC and in one nobody has edited still stop after ${way}`, async (t) => {
    const native = assembleLogic("assignn(v40, 1);\ncall(2);\nreturn;", {
      dictionary: new Map(),
    }).payload;
    const h = await main({ "logic:1": native });
    t.after(() => h.ctx.fns.stopTimers());
    const shown = derivedLogicSource(native, "2.936", []).source.split("\n");
    h.send({
      type: "debugConfigure",
      id: 2,
      epoch: h.last("debugAttached").epoch,
      revision: 1,
      breakpoints: [
        {
          id: "native",
          enabled: true,
          logic: 1,
          line: shown.indexOf("call(2);") + 1,
          mode: "statement",
        },
        { id: "edited", enabled: true, logic: 2, line: 1, mode: "statement" },
      ],
    });
    const next = compileProjectDocuments({
      files: Object.fromEntries(h.build.files()),
      documents: {
        ...h.documents,
        "logic:1": native,
        "logic:2": h.documents["logic:2"].replace("v42, 3", "v42, 4"),
      },
      profileId: "2.936",
    });
    assert.equal((await update(admissionFor(h), next)).status, "committed");
    assert.deepEqual(
      h.last("debugSessionReset").breakpoints.map(({ id, binding }) => [id, binding.bound]),
      [
        ["native", true],
        ["edited", true],
      ],
    );
    h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
    const stop = h.last("debugStopped");
    assert.equal(stop.buildId, next.build.identity.buildId);
    assert.deepEqual(stop.reasons, [{ kind: "breakpoint", id: "native", hitCount: 1 }]);
    h.send({
      type: "debugResume",
      id: 4,
      epoch: stop.epoch,
      stopId: stop.stopId,
      action: "continue",
    });
    assert.deepEqual(h.last("debugStopped").reasons, [
      { kind: "breakpoint", id: "edited", hitCount: 1 },
    ]);
  });

for (const [way, update] of UPDATES)
  test(`a second new word reaches a game with a breakpoint by ${way}`, async (t) => {
    const withWords = (...list: string[]) => ({
      "logic:1": `if (said("${list.at(-1)}")) {\n  set(f40);\n}\nassignn(v41, 2);\nreturn;`,
      words: buildWordsTok(list.map((word, index) => ({ word, id: 300 + index }))),
    });
    const h = await main();
    t.after(() => h.ctx.fns.stopTimers());
    h.send({
      type: "debugConfigure",
      id: 2,
      epoch: h.last("debugAttached").epoch,
      revision: 1,
      breakpoints: [{ id: "after", enabled: true, logic: 1, line: 4, mode: "statement" }],
    });
    const admission = admissionFor(h);
    const build = (previous: ProjectDocumentsCompile, documents: Record<string, unknown>) =>
      compileProjectDocuments({
        files: Object.fromEntries(previous.files()),
        documents: { ...h.documents, ...documents } as Record<string, string | Uint8Array>,
        profileId: "2.936",
      });
    const first = build(h.build, withWords("sword"));
    assert.equal((await admission.admit(first, [], "keep")).status, "committed");
    const second = await update(admission, build(first, withWords("sword", "crown")));
    assert.equal(second.status, "committed", second.reason);
    assert.equal(h.last("debugSessionReset").breakpoints[0]?.binding.bound, true);
    assert.ok(h.ctx.run.debugger.epoch > 0);
  });

test("Update leaves a game that stands at a breakpoint there, and goes in after Continue", async (t) => {
  const h = await main();
  t.after(() => h.ctx.fns.stopTimers());
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  h.send({
    type: "debugConfigure",
    id: 2,
    epoch: h.last("debugAttached").epoch,
    revision: 1,
    breakpoints: [{ id: "call", enabled: true, logic: 1, line: 2, mode: "statement" }],
  });
  h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  const stop = h.last("debugStopped");
  const next = compileProjectDocuments({
    files: Object.fromEntries(h.build.files()),
    documents: {
      ...h.documents,
      "logic:1": `${h.documents["logic:1"].replace("return;", "")}if (said("look")) { print("New"); }\nreturn;`,
      words: '[["look",10]]',
    },
    profileId: "2.936",
  });
  const admission = admissionFor(h);
  const press = () => admission.admit(next, [], undefined, { room: 0 });
  assert.equal((await press()).status, "deferred");
  assert.equal(h.ctx.run.engine, h.engine);
  assert.equal(h.last("debugStopped").stopId, stop.stopId);
  h.send({
    type: "debugResume",
    id: 3,
    epoch: stop.epoch,
    stopId: stop.stopId,
    action: "continue",
  });
  assert.equal((await press()).status, "committed");
  assert.equal(h.ctx.run.engine, h.engine);
  assert.equal(h.last("debugSessionReset").breakpoints[0]?.binding.bound, true);
});

for (const beginning of [false, true]) {
  test(`Launch replacement keeps armed breakpoints on an updated engine (beginning=${beginning})`, async (t) => {
    const h = await main();
    t.after(() => h.ctx.fns.stopTimers());
    h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
    h.send({ type: "startRecording", id: 19 });
    assert.ok(h.ctx.run.recording.recording, JSON.stringify(h.last("recordingStarted")));
    h.send({
      type: "debugConfigure",
      id: 20,
      epoch: h.last("debugAttached").epoch,
      revision: 1,
      breakpoints: [{ id: "entry", enabled: true, logic: 1, line: 1, mode: "statement" }],
    });
    const documents = {
      ...h.documents,
      "logic:1": h.documents["logic:1"].replace("v40, 1", "v40, 9"),
    };
    const build = compileProjectDocuments({
      files: Object.fromEntries(h.build.files()),
      documents,
      profileId: "2.936",
    });
    const prepared = prepareRoomLaunch(h.ctx, { room: 0, beginning }, build.files(), undefined, {
      sources: Object.fromEntries(
        Object.entries(documents)
          .filter(([key]) => key.startsWith("logic:"))
          .map(([key, source]) => [key.slice(6), source]),
      ),
      sourceBindings: {},
      bindings: {},
    });
    assert.ok(
      prepared.debugSession,
      "attached launches prevalidate debugger plans against the candidate",
    );
    h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
    assert.equal(h.last("debugStopped").location?.logic, 1);
    const query = (async (type, extra) => {
      h.send({ type, id: 21, ...extra } as WorkerInbound);
      return h.last("previewUpdateResult");
    }) as WorkerQueryFn;
    const admission = createMainProjectAdmission({
      ...h.grant,
      current: () => true,
      query,
      waitForContinue: () => {
        throw new Error("Replacement must not wait for the abandoned breakpoint stop.");
      },
    });
    await admission.reenter(build, [], { room: 0, beginning });
    assert.equal(
      h.last("previewUpdateResult").status,
      "committed",
      JSON.stringify(h.last("previewUpdateResult")),
    );
    assert.notEqual(h.ctx.run.engine, h.engine);
    assert.equal(h.ctx.run.debugger.engine, h.ctx.run.engine);
    assert.equal(h.ctx.run.projectAdmission?.engine, h.ctx.run.engine);
    assert.equal(h.ctx.run.recording.recording, null);
    assert.ok(h.ctx.run.debugger.epoch > 0, "breakpoints remain attached after replacement");
    assert.equal(h.last("debugStopped").buildId, build.build.identity.buildId);
    assert.ok(h.last("debugStopped").reasons.some((r) => r.kind === "breakpoint"));
    assert.equal(
      h.ctx.run.engine!.vars[40],
      beginning ? 0 : 1,
      "the breakpoint stops before the new assignment",
    );
  });
}
