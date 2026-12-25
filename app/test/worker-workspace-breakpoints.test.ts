/** The dots in Create and the real worker, with every message between them delivered by hand. */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate as turn } from "node:timers/promises";
import { computed, effectScope, nextTick, reactive, ref, shallowRef } from "vue";
import { createWorkerContext } from "../src/worker/context.ts";
import { createEngineHost } from "../src/worker/host.ts";
import { onWorkerMessage } from "../src/worker/dispatch.ts";
import { createMainProjectAdmission } from "../src/engine/mainProjectAdmission.ts";
import { createWorkerQueries } from "../src/engine/workerQueries.ts";
import {
  createExecutionDebugLink,
  type ExecutionDebugEvent,
} from "../src/engine/executionDebugLink.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { useWorkspaceDebug } from "../src/studio/workspace/useWorkspaceDebug.ts";
import type { WorkerControl, WorkerInbound, WorkerQueryFn } from "../src/worker/workerProtocol.ts";
import {
  compileProjectDocuments,
  type ProjectDocumentsCompile,
} from "../../src/authoring/projectDocuments.ts";
import { ProjectModel, type ProjectSnapshot } from "../../src/authoring/projectModel.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer, openContainer } from "../../src/container/container.ts";
import { sha256Hex } from "../../src/crypto.ts";

/** Runs in every cycle, so a breakpoint in it stops the next one. */
const LOGIC_1 = "assignn(v40, 1);\ncall(2);\nassignn(v41, 2);\nreturn;";
const LOGIC_2 = "assignn(v42, 3);\nreturn;";
const EVENTS: Record<string, true> = {
  debugStopped: true,
  debugDetached: true,
  debugSessionReset: true,
};

/** `saved`: the breakpoints that the last visit left in this browser. */
async function create(t: TestContext, saved?: { breakpoints: object[]; disabled: boolean }) {
  const toPage: WorkerControl[] = [];
  const toWorker: WorkerInbound[] = [];
  const ctx = createWorkerContext({
    control: (message) => toPage.push(message),
    presentation: () => {},
    now: () => 0,
  });
  ctx.host = createEngineHost(ctx);
  let documents: Record<string, string> = {
    "logic:0": "load.pic(0); draw.pic(0); show.pic(); call(1); return;",
    "picture:0": "vis 0\nfill 1,1\nend\n",
    "logic:1": LOGIC_1,
    "logic:2": LOGIC_2,
  };
  const files = Object.fromEntries(createContainer().files);
  const compile = () => compileProjectDocuments({ files, documents, profileId: "2.936" });
  const capture = (build: ProjectDocumentsCompile) =>
    new ProjectModel({ documents: build.documents(), digest: sha256Hex, build }).capture();
  const first = compile();
  onWorkerMessage(ctx, {
    type: "boot",
    files: Object.fromEntries(first.files()),
    words: [],
    projectMode: "create",
    projectDocuments: writeProjectWorkspace(documents),
  });
  await ctx.projectLoader.loading;
  ctx.fns.stopTimers();
  const boot = toPage.find((message) => message.type === "booted");
  assert.ok(boot?.type === "booted" && boot.projectAdmission);
  toPage.length = 0;

  const queries = createWorkerQueries();
  const query = ((type, extra, timeout) =>
    queries.query(
      () =>
        ({
          postMessage: (message: WorkerInbound) => toWorker.push(structuredClone(message)),
        }) as unknown as Worker,
      type,
      extra,
      timeout,
    )) as WorkerQueryFn;
  const link = createExecutionDebugLink(query);
  const admission = createMainProjectAdmission({
    ...boot.projectAdmission,
    query,
    current: () => true,
    waitForContinue: () => link.waitForContinue(),
  });

  const drafts = new Map<string, string>();
  if (saved) {
    const getItem = (key: string) => (key.includes("Breakpoints") ? JSON.stringify(saved) : null);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: { getItem, setItem() {} },
    });
    t.after(() => Reflect.deleteProperty(globalThis, "localStorage"));
  }
  const session = {
    closed: false,
    pendingRestart: null as { action: string; reason: string } | null,
    drafts: () => ({
      changes: () => [...drafts].map(([key, content]) => ({ key, content })),
    }),
  };
  const engine = {
    state: reactive({ recording: { active: false }, historyView: { active: false } }),
    currentGame: () => ({ projectId: "breakpoints" }),
    getProjectSession: () => session,
    loadExecutionDebug: async () => link,
    roomMap: { currentRoom: computed(() => null) },
  } as unknown as EngineApi;
  const creating = ref(true);
  const snapshot = shallowRef<ProjectSnapshot | undefined>(capture(first));
  const editor = createWorkspaceEditor(engine);
  const scope = effectScope();
  const workspace = scope.run(() =>
    useWorkspaceDebug({
      creating: () => creating.value,
      engine,
      editor,
      snapshot,
      profile: () => "2.936",
    }),
  )!;
  for (const logic of [1, 2])
    workspace.logicEditors.set(`logic:${logic}`, {
      cursor: () => undefined,
      displayedSource: () => drafts.get(`logic:${logic}`) ?? documents[`logic:${logic}`],
      navigate: () => {},
    });
  t.after(() => {
    scope.stop();
    queries.drainPendingQueries();
    ctx.fns.stopTimers();
  });

  /** The worker reads its next messages. */
  async function worker(count = Infinity): Promise<void> {
    for (; count > 0 && toWorker.length; count--) {
      onWorkerMessage(ctx, toWorker.shift()!);
      await ctx.debuggerLoader.loading;
      await turn();
    }
  }
  /** This many answers to a list of breakpoints still get lost. */
  const lost = { answers: 0 };
  /** The page hears its next messages. */
  async function page(count = Infinity): Promise<void> {
    for (; count > 0 && toPage.length; count--) {
      const message = toPage.shift()!;
      if (message.type === "debugConfigured" && lost.answers-- > 0)
        queries.rejectQuery(message.id, new Error("The game did not answer."));
      else if (message.type === "debugError")
        queries.rejectQuery(message.id, new Error(message.error));
      else if (EVENTS[message.type]) link.handle(message as ExecutionDebugEvent);
      else if ("id" in message && typeof message.id === "number")
        queries.resolveQuery(message.id, message);
      await turn();
    }
  }
  /** Everything on its way arrives. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 12; round++) {
      await worker();
      await page();
      await nextTick();
      await turn();
    }
  }
  /** Lets the page post what it is about to post, and nothing arrive. */
  async function post(): Promise<void> {
    for (let round = 0; round < 6; round++) await turn();
  }
  function publish(build: ProjectDocumentsCompile): void {
    snapshot.value = capture(build);
    editor.changeCount.value = drafts.size;
  }
  const h = {
    ctx,
    engine,
    editor,
    worker,
    page,
    workspace,
    settle,
    post,
    lost,
    creating,
    admission,
    publish,
    session,
    /** The project with other text, compiled; nothing hears of it yet. */
    compileWith(changes: Record<string, string>): ProjectDocumentsCompile {
      documents = { ...documents, ...changes };
      return compile();
    },
    /** Play or Create, in the order of the app: the worker hears of it first. */
    async go(mode: "play" | "create"): Promise<void> {
      const reply =
        mode === "play"
          ? query("projectPlay", {}).then(({ ok }) => ok)
          : query("projectCreate", { progressMode: "create" }).then(({ grant }) => !!grant);
      creating.value = mode === "create";
      await nextTick();
      await settle();
      assert.equal(await reply, true);
      ctx.fns.stopTimers();
    },
    query,
    waiting: () => toWorker.map(({ type }) => type),
    /** F9 on a line. */
    toggle: (logic: number, line: number) => workspace.toggleBreakpoint(`logic:${logic}`, line),
    dots: () =>
      workspace.debug.value?.state.breakpoints.map(({ logic, line }) => `${logic}:${line}`) ?? [],
    problem: () => workspace.debug.value?.state.error ?? "",
    /** An edit that is not in the game yet. */
    async edit(logic: number, source: string): Promise<void> {
      drafts.set(`logic:${logic}`, source);
      editor.changeCount.value = drafts.size;
      await nextTick();
    },
    /** What the Update buttons do: compile the edits, send them, publish them on the page. */
    update(way: "keep" | "restart"): Promise<void> {
      const applied = [...drafts];
      documents = { ...documents, ...Object.fromEntries(applied) };
      const build = compile();
      editor.busy.value = true;
      return (async () => {
        if (way === "restart") await workspace.armRun(() => true);
        const outcome = await (way === "restart"
          ? admission.restart(build, [])
          : admission.admit(build, [], "keep"));
        assert.equal(outcome.status, "committed", outcome.reason);
        for (const [key, content] of applied) if (drafts.get(key) === content) drafts.delete(key);
        session.pendingRestart = null;
        publish(build);
        ctx.fns.stopTimers();
        await nextTick();
        editor.busy.value = false;
        await nextTick();
      })();
    },
    async run(command: "start" | "stop"): Promise<void> {
      const done = editor.debugCommand.value!(command);
      await settle();
      await done;
      await settle();
    },
    /** The game plays on for a few cycles; says where it stopped. */
    async play(cycles = 3): Promise<string> {
      for (let cycle = 0; cycle < cycles; cycle++)
        ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
      await settle();
      const stop = link.stopped.value;
      return stop ? (workspace.debug.value?.status.value ?? "Paused") : "plays";
    },
    records: () => ctx.history.segment !== null,
    stands: () => ctx.run.engine!.executionStopInfo !== null,
    /** The new run plays a few cycles, and the page has not heard of it yet. */
    async restarts(): Promise<void> {
      // Until then the app holds the game still.
      const old = ctx.run.engine;
      for (let round = 0; round < 12 && ctx.run.engine === old; round++) {
        await page();
        await post();
        await worker();
      }
      assert.notEqual(ctx.run.engine, old);
      for (let cycle = 0; cycle < 3; cycle++) ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
    },
    /** An Update from its click until everything about it has arrived. */
    async updated(way: "keep" | "restart"): Promise<void> {
      // A paused game takes an Update at Continue.
      if (link.stopped.value) await h.run("start");
      const done = h.update(way);
      await settle();
      await done;
      await settle();
    },
  };
  return h;
}

test("a breakpoint stops the game, and play is recorded again once the last one is gone", async (t) => {
  const h = await create(t);
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
  void h.toggle(1, 1);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  void h.toggle(1, 1);
  await h.settle();
  await h.run("start");
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
});

test("the first breakpoint stops the game when an Update reaches it in the same moment", async (t) => {
  const h = await create(t);
  await h.edit(2, LOGIC_2.replace("3", "4"));
  void h.toggle(1, 1);
  // The page is still reading the game for its first breakpoint when the Update goes out.
  await h.post();
  assert.deepEqual(h.waiting(), ["debugAttach"]);
  const updated = h.update("keep");
  await h.post();
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), ["1:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("the first breakpoint stops the game when it is set while an Update is on its way", async (t) => {
  const h = await create(t);
  await h.edit(2, LOGIC_2.replace("3", "4"));
  const updated = h.update("keep");
  await h.post();
  void h.toggle(1, 1);
  await h.post();
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), ["1:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("another breakpoint is kept when it is set while an Update is on its way", async (t) => {
  const h = await create(t);
  void h.toggle(1, 3);
  await h.settle();
  await h.edit(2, LOGIC_2.replace("3", "4"));
  const updated = h.update("keep");
  await h.post();
  void h.toggle(1, 1);
  await h.post();
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), ["1:3", "1:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("play is recorded once breakpoints are off, also while their LOGIC has an edit that waits", async (t) => {
  const h = await create(t);
  void h.toggle(1, 1);
  await h.settle();
  await h.edit(1, `${LOGIC_1}\n// More.`);
  void h.editor.disableBreakpoints.value!(true);
  await h.settle();
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
});

test("breakpoints stop the game in Create, never in Play, and again back in Create", async (t) => {
  const h = await create(t);
  await h.play();
  void h.toggle(1, 1);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  await h.go("play");
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
  await h.go("create");
  assert.deepEqual(h.dots(), ["1:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("a breakpoint keeps working in a LOGIC with an edit that waits, also after Play and back", async (t) => {
  const h = await create(t);
  await h.play();
  void h.toggle(1, 1);
  await h.settle();
  await h.edit(1, `${LOGIC_1}\n// More.`);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  await h.go("play");
  await h.go("create");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("leaving Create while an Update lands pauses nothing in Play", async (t) => {
  const h = await create(t);
  void h.toggle(1, 1);
  await h.settle();
  await h.edit(2, LOGIC_2.replace("3", "4"));
  const updated = h.update("keep");
  await h.post();
  h.creating.value = false;
  await nextTick();
  await h.settle();
  await updated;
  await h.settle();
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
});

const saved = (disabled: boolean) => ({
  breakpoints: [{ id: "1:1", logic: 1, line: 1, mode: "statement", enabled: true }],
  disabled,
});

test("a game that opens in Create stops at the breakpoints of the last visit", async (t) => {
  const h = await create(t, saved(false));
  await h.settle();
  assert.deepEqual(h.dots(), ["1:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("a game that opens with breakpoints disabled plays on and is recorded, until they are on", async (t) => {
  const h = await create(t, saved(true));
  await h.settle();
  assert.deepEqual(h.dots(), ["1:1"]);
  assert.equal(h.editor.breakpointsDisabled.value, true);
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
  void h.editor.disableBreakpoints.value!(false);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("a breakpoint in an edited LOGIC waits for the Update, and the others go on working", async (t) => {
  const h = await create(t);
  await h.edit(2, `assignn(v43, 9);\n${LOGIC_2}`);
  void h.toggle(2, 1);
  await h.settle();
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true, "nothing can stop the game yet");
  void h.toggle(1, 3);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  await h.run("start");
  const updated = h.update("restart");
  await h.restarts();
  assert.equal(h.stands(), true, "the new run stops there by itself");
  assert.equal(h.ctx.run.engine!.vars[43], 0, "in its first pass");
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), ["2:1", "1:3"]);
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1");
});

test("a breakpoint set while an Update and restart is on its way stops the new run", async (t) => {
  const h = await create(t);
  void h.toggle(1, 3);
  await h.settle();
  await h.edit(2, `assignn(v43, 9);\n${LOGIC_2}`);
  const updated = h.update("restart");
  await h.post();
  void h.toggle(2, 1);
  await h.restarts();
  assert.equal(h.stands(), true);
  assert.equal(h.ctx.run.engine!.vars[43], 0);
  // More typing in that LOGIC does not take the breakpoint away from the run it was set for.
  await h.edit(2, `assignn(v43, 9);\n${LOGIC_2}\n// More.`);
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), ["1:3", "2:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1");
  await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1");
  assert.equal(h.problem(), "");
});

test("clearing the last breakpoint while an Update is on its way keeps it cleared", async (t) => {
  const h = await create(t);
  void h.toggle(1, 1);
  await h.settle();
  await h.edit(2, LOGIC_2.replace("3", "4"));
  const updated = h.update("keep");
  await h.post();
  void h.toggle(1, 1);
  await h.post();
  await h.settle();
  await updated;
  await h.settle();
  assert.deepEqual(h.dots(), []);
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
  assert.equal(h.problem(), "");
});

for (const how of ["removed", "disabled"] as const)
  test(`with every breakpoint ${how}, Update and restart records the new run from its start`, async (t) => {
    const h = await create(t);
    void h.toggle(1, 1);
    await h.settle();
    assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
    if (how === "removed") void h.toggle(1, 1);
    else void h.editor.disableBreakpoints.value!(true);
    await h.settle();
    await h.edit(2, LOGIC_2.replace("3", "4"));
    const updated = h.update("restart");
    await h.restarts();
    assert.equal(h.ctx.run.engine!.vars[42], 4, "the new run plays");
    assert.equal(h.records(), true);
    await h.settle();
    await updated;
    await h.settle();
    assert.equal(await h.play(), "plays");
    assert.equal(h.records(), true);
  });

test("an Update and restart that is refused leaves the game and its breakpoints as they were", async (t) => {
  const h = await create(t);
  void h.toggle(1, 3);
  await h.settle();
  await h.edit(2, `assignn(v43, 9);\n${LOGIC_2}`);
  void h.toggle(2, 2);
  await h.settle();
  h.editor.busy.value = true;
  // The game holds both now. Line 2 of the running LOGIC 2 is its return.
  const armed = h.workspace.armRun(() => true);
  await h.settle();
  await armed;
  h.editor.busy.value = false;
  await nextTick();
  await h.settle();
  assert.deepEqual(h.dots(), ["1:3", "2:2"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  assert.equal(h.problem(), "");
});

test("a dot never stops the game at another statement while the page has a newer text", async (t) => {
  const h = await create(t);
  void h.toggle(2, 1);
  await h.settle();
  // Undo brought a text that the running game cannot take without a restart.
  const newer = `assignn(v45, 9);\n${LOGIC_1}`;
  h.session.pendingRestart = { action: "restart", reason: "" };
  h.publish(h.compileWith({ "logic:1": newer }));
  await h.settle();
  void h.toggle(1, 3);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1");
  await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1", "line 3 is another statement there");
  assert.deepEqual(h.dots(), ["2:1", "1:3"]);
  await h.updated("restart");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  assert.equal(h.problem(), "");
});

test("the first breakpoint waits without a word while the page asks for a restart", async (t) => {
  const h = await create(t);
  h.session.pendingRestart = { action: "restart", reason: "" };
  h.publish(h.compileWith({ "logic:1": `assignn(v45, 9);\n${LOGIC_1}` }));
  await h.settle();
  void h.toggle(1, 2);
  await h.settle();
  assert.equal(h.problem(), "");
  assert.equal(await h.play(), "plays");
  await h.updated("restart");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 2");
});

test("a breakpoint goes when it is cleared during a game test recording, and the test stays good", async (t) => {
  const h = await create(t);
  await h.play();
  void h.toggle(1, 1);
  await h.settle();
  const started = h.query("startRecording");
  await h.settle();
  assert.equal((await started).ok, true);
  h.engine.state.recording.active = true;
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  void h.toggle(1, 1);
  await h.settle();
  await h.run("start");
  assert.equal(await h.play(), "plays");
  void h.toggle(1, 1);
  void h.editor.disableBreakpoints.value!(true);
  void h.editor.disableBreakpoints.value!(false);
  await h.settle();
  assert.equal(await h.play(), "plays", "a new one waits until the recording ends");
  assert.equal(h.ctx.run.recording.recording?.tainted, null);
  h.engine.state.recording.active = false;
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("a breakpoint set while History is open stops the game once History closes", async (t) => {
  const h = await create(t);
  await h.play();
  h.ctx.view.recording = {} as never;
  h.engine.state.historyView.active = true;
  void h.toggle(1, 1);
  await h.settle();
  assert.equal(h.problem(), "");
  h.ctx.view.recording = null;
  h.engine.state.historyView.active = false;
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("Continue works after the game's answer about the breakpoints was lost", async (t) => {
  const h = await create(t);
  h.lost.answers = 1;
  void h.toggle(1, 1);
  await h.settle();
  assert.equal(h.problem(), "The game did not answer.");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  await h.run("start");
  assert.equal(h.problem(), "");
  assert.equal(h.ctx.run.engine!.executionStopInfo, null);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});

test("breakpoints stop a game that restarts itself, also one set in that moment", async (t) => {
  const h = await create(t);
  await h.edit(2, `if (isset(f50)) { restart.game(); }\n${LOGIC_2}`);
  await h.updated("keep");
  void h.toggle(1, 3);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
  // The game restarts without asking.
  h.ctx.run.engine!.flags[16] = 1;
  h.ctx.run.engine!.flags[50] = 1;
  await h.run("start");
  for (let cycle = 0; cycle < 2; cycle++) h.ctx.fns.stepHostTick(10, { cycle: true, sound: 0 });
  void h.toggle(1, 1);
  await h.settle();
  assert.deepEqual(h.dots(), ["1:3", "1:1"]);
  if (h.ctx.run.engine!.executionStopInfo) await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("breakpoints work again after the Agent rewrote their LOGIC", async (t) => {
  const h = await create(t);
  void h.toggle(1, 1);
  await h.settle();
  const next = h.compileWith({ "logic:1": "assignn(v40, 7);\nreturn;" });
  const payload = openContainer(new Map(next.files())).getResource("logic", 1)!;
  onWorkerMessage(h.ctx, {
    type: "patch",
    resources: [{ kind: "logic", num: 1, payload }],
  } as WorkerInbound);
  await h.settle();
  void h.toggle(2, 1);
  await h.settle();
  const admitted = h.admission.admitPreparedRoom!(next, []);
  await h.settle();
  assert.equal((await admitted).status, "committed");
  h.publish(next);
  await h.settle();
  assert.deepEqual(h.dots(), ["1:1", "2:1"]);
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  assert.equal(h.problem(), "");
});

test("a breakpoint set in the running source works at once, whatever the edit says", async (t) => {
  const h = await create(t);
  void h.toggle(2, 1);
  await h.settle();
  await h.edit(1, `assignn(v45, 9);\n${LOGIC_1}`);
  assert.equal(await h.play(), "Paused at LOGIC 2, line 1");
  void h.toggle(1, 3);
  await h.settle();
  assert.equal(h.problem(), "Show running source to set a breakpoint in this build.");
  assert.deepEqual(h.dots(), ["2:1"]);
  const editor = h.workspace.logicEditors.get("logic:1")!;
  h.workspace.logicEditors.set("logic:1", { ...editor, displayedSource: () => LOGIC_1 });
  void h.toggle(1, 3);
  await h.settle();
  await h.run("start");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 3");
});

test("Stop lets the game go on through typing, until the next restart or changed breakpoint", async (t) => {
  const h = await create(t);
  void h.toggle(1, 1);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  await h.run("stop");
  assert.equal(await h.play(), "plays");
  assert.equal(h.records(), true);
  await h.edit(2, `${LOGIC_2}\n// More.`);
  await h.settle();
  assert.equal(await h.play(), "plays");
  await h.updated("restart");
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
  await h.run("stop");
  void h.toggle(1, 3);
  await h.settle();
  assert.equal(await h.play(), "Paused at LOGIC 1, line 1");
});
