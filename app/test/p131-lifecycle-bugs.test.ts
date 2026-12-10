import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stripTypeScriptTypes } from "node:module";
import { createContainer } from "../../src/container/container.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { occupiedProjectNumbers } from "../../src/authoring/projectRenumber.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { openProjectSession } from "../src/project/projectSession.ts";
import { commitProject, loadAuthoredGameWithHistoryLifetime } from "../src/project/gameStorage.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { testProjectId } from "./identity.ts";

installIndexedDbFixture();
installWebLocksFixture();

const values = new Map<string, string>();
const storage = {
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
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
const frames = new Map<number, FrameRequestCallback>();
let frame = 0;
Object.defineProperty(globalThis, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => {
    frames.set(++frame, callback);
    return frame;
  },
});
Object.defineProperty(globalThis, "cancelAnimationFrame", {
  configurable: true,
  value: (id: number) => frames.delete(id),
});
function journals() {
  return [...values.entries()].filter(([key]) => key.startsWith("monotio_agi.project-writes."));
}
function paint() {
  const callbacks = [...frames.values()];
  frames.clear();
  for (const callback of callbacks) callback(0);
}

async function session(name: string) {
  values.clear();
  frames.clear();
  const documents = {
    "logic:0": "return;",
    "picture:1": Uint8Array.of(255),
    notes: "UNEDITED_SENTINEL",
  };
  const image = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  const projectId = testProjectId(name);
  await commitProject({
    projectId,
    workspaceId: "initial",
    commitId: "initial",
    expected: null,
    buildId: image.build.identity.buildId,
    documents: [],
    data: {
      title: name,
      files: Object.fromEntries(image.files()),
      words: [],
      workspace: writeProjectWorkspace(documents),
    },
  });
  const opened = (await loadAuthoredGameWithHistoryLifetime(projectId))!;
  return openProjectSession({
    publish: () => {},
    data: opened.data,
    lifetime: opened.lifetime!,
    admission: {
      runToken: name,
      admit: async () => ({
        status: "committed",
        expected: null,
        current: null,
        patchGeneration: 1,
      }),
    },
  });
}
async function edit(owner: ReturnType<typeof openProjectSession>, content: string) {
  await owner.submit({
    proposal: owner.model.propose(owner.model.capture(), "Message", [{ key: "logic:0", content }]),
    label: "Message",
    origin: "logic",
    author: "creator",
  });
}

const appSource = readFileSync(new URL("../src/App.vue", import.meta.url), "utf8");
const pictureSource = readFileSync(
  new URL("../src/studio/PictureStudio.vue", import.meta.url),
  "utf8",
);
const workspaceSource = readFileSync(
  new URL("../src/studio/workspace/CreateWorkspace.vue", import.meta.url),
  "utf8",
);
const playSource = readFileSync(new URL("../src/play/PlayArea.vue", import.meta.url), "utf8");
const projectCoreSource = readFileSync(
  new URL("../src/project/projectSessionCore.ts", import.meta.url),
  "utf8",
);

function section(source: string, start: string, end: string): string {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `missing section start: ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `missing section end: ${end}`);
  return source.slice(first, last);
}
function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}
function logicProjectOpener(
  engine: unknown,
  lib: unknown,
  shell: unknown,
  loadAuthoredGame: unknown,
  workspaceEditor: unknown,
): (projectId: string) => Promise<void> {
  const body = stripTypeScriptTypes(
    section(appSource, "async function openLogicProject", "shellBridge.openLogicProject ="),
  ).replace('await import("./project/projectWorkspaceSource.ts")', "projectWorkspaceSource");
  const evaluate = new Function(
    "engine",
    "lib",
    "shell",
    "loadAuthoredGame",
    "workspaceEditor",
    "projectWorkspaceSource",
    `let logicProjectGeneration = 0;\n${body}\nreturn openLogicProject;`,
  );
  return evaluate(engine, lib, shell, loadAuthoredGame, workspaceEditor, {
    inspectEditableProject: () => ({ documents: { "logic:1": "return;" } }),
  }) as (projectId: string) => Promise<void>;
}

test("disposing a project session retires its scheduled recovery-journal frame", async () => {
  const owner = await session("p131-dispose-journal-frame");
  await edit(owner, 'print("pending"); return;');
  assert.equal(frames.size, 1);
  owner.dispose();
  assert.equal(frames.size, 0);
  paint();
  assert.equal(journals().length, 1);
  const dispose = section(projectCoreSource, "    dispose() {", "  };");
  assert.match(
    dispose,
    /cancelScheduledJournal\(\)/,
    "dispose itself must own the scheduled-frame cancellation",
  );
});

test("opening a LOGIC project waits for Create mode before reading the project", async () => {
  const order: string[] = [];
  let finishMode!: () => void;
  const mode = new Promise<boolean>((resolve) => {
    finishMode = () => {
      order.push("mode finished");
      resolve(true);
    };
  });
  const open = logicProjectOpener(
    {
      setProjectMode: () => {
        order.push("mode");
        return mode;
      },
      currentGame: () => ({ projectId: "project" }),
    },
    { savedGames: { value: [] }, onPlayLibraryGame: async () => {} },
    { expectCreate: () => {}, setMode: () => {} },
    async () => {
      order.push("load");
      return null;
    },
    { open: () => {} },
  );
  const pending = open("project");
  await Promise.resolve();
  finishMode();
  await pending;
  assert.deepEqual(order, ["mode", "mode finished", "load"]);
});

test("a superseded LOGIC project opening stops before reading storage", async () => {
  let modeCalls = 0;
  let finishFirstMode!: () => void;
  const firstMode = new Promise<boolean>((resolve) => {
    finishFirstMode = () => resolve(true);
  });
  let loads = 0;
  const open = logicProjectOpener(
    {
      setProjectMode: () => (++modeCalls === 1 ? firstMode : Promise.resolve(true)),
      currentGame: () => ({ projectId: "project" }),
    },
    { savedGames: { value: [] }, onPlayLibraryGame: async () => {} },
    { expectCreate: () => {}, setMode: () => {} },
    async () => {
      loads++;
      return null;
    },
    { open: () => {} },
  );
  const first = open("project");
  const second = open("project");
  await second;
  finishFirstMode();
  await first;
  assert.equal(loads, 1, "only the latest opening may reach project storage");
});

function mountApplicationHarness(reconcile: Promise<void>) {
  let mounts = 0;
  const body = stripTypeScriptTypes(
    section(appSource, "async function mountApplication", "onMounted(() =>"),
  ).replaceAll("import.meta.hot", "hot");
  const env = {
    location: { hash: "" },
    window: { addEventListener: () => {}, removeEventListener: () => {} },
    document: { addEventListener: () => {}, removeEventListener: () => {} },
    isGameRoute: () => false,
    parseGameHash: () => null,
    clearPlayHash: () => {},
    fullscreen: { mount: () => {}, unmount: () => {}, value: false },
    AUDIO_UNLOCK_EVENTS: [],
    reconcileGameIndex: () => reconcile,
    lib: {
      mountCatalog: () => {
        mounts++;
      },
      refreshLibrary: () => {},
      refreshLibraryIfChanged: () => {},
      refreshUnsupportedProjects: async () => {},
      refreshPendingAutosave: () => {},
      routedResume: async () => "absent",
    },
    discoverGames: async () => {},
    state: { phase: "idle" },
    shell: {
      reset: () => {},
      retireAutosavePrompt: () => {},
      agentRequestsGameInstall: () => false,
    },
    onMenuHashChange: () => {},
    onPopState: () => {},
    resizeViewport: () => {},
    releaseMovement: () => {},
    unlockAudioFromGesture: () => {},
    onGlobalKeydown: () => {},
    onGlobalKeyup: () => {},
    onPageHidden: () => {},
    onPageHide: () => {},
    llmConfig: () => ({}),
    resumeFromRecord: async () => false,
    watchHashTarget: () => null,
    startWalkthrough: async () => {},
    followUnsupportedProjectRoute: () => false,
    followEmptyProjectRoute: async () => false,
    openRoutedGame: async () => {},
    hot: null,
  };
  const names = Object.keys(env).join(",");
  const evaluate = new Function(
    "env",
    `const {${names}} = env;
let appUnmounted = false;
${body}
return {
      mountApplication,
      unmount() { appUnmounted = true; },
    };`,
  );
  const mounted = evaluate(env) as { mountApplication(): Promise<void>; unmount(): void };
  return {
    ...mounted,
    mounts: () => mounts,
  };
}

test("unmounting during library reconciliation never mounts the catalog", async () => {
  let finishReconcile!: () => void;
  const reconcile = new Promise<void>((resolve) => {
    finishReconcile = resolve;
  });
  const app = mountApplicationHarness(reconcile);
  const pending = app.mountApplication();
  app.unmount();
  finishReconcile();
  await pending;
  assert.equal(app.mounts(), 0);
});

test("releasing a trace drag commits the final computed transform", () => {
  const body = stripTypeScriptTypes(
    section(pictureSource, "function applyTrace", "function traceKey"),
  );
  const evaluate = new Function(
    "traceDragInitial",
    "traceFrame",
    "underlay",
    `let traceDrag = traceDragInitial;\n${body}\nreturn { applyTrace, releaseTrace };`,
  );
  const calls: { x: number; y: number; scale: number; commit: boolean }[] = [];
  const underlay = {
    transform: { x: 0, y: 0, scale: 1 },
    adjust: (next: { x: number; y: number; scale: number }, commit: boolean) => {
      calls.push({ ...next, commit });
    },
  };
  const trace = evaluate(
    {
      pointer: 1,
      x: 100,
      y: 100,
      width: 100,
      height: 100,
      kind: "move",
      from: { x: 0, y: 0, scale: 1 },
    },
    { cancel: () => {} },
    underlay,
  ) as { releaseTrace(event: { pointerId: number; clientX: number; clientY: number }): void };
  trace.releaseTrace({ pointerId: 1, clientX: 116, clientY: 100 });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.commit, false);
  assert.equal(calls[1]!.commit, true);
  assert.ok(Math.abs(calls[1]!.x - 25.6) < 0.000001);
  assert.equal(calls[1]!.x, calls[0]!.x);
});

test("a margin drag has one owner-cancel path for read-only and unmount", () => {
  const body = stripTypeScriptTypes(
    section(pictureSource, "const margin = (() => {", "})();\nonBeforeUnmount(margin.abort);") +
      "})();",
  );
  const evaluate = new Function("stage", "viewport", "tools", "input", `${body}\nreturn margin;`);
  const calls: string[] = [];
  const pane = { getBoundingClientRect: () => ({ left: 0, top: 0 }) };
  const target = {
    clientLeft: 0,
    clientTop: 0,
    clientWidth: 500,
    clientHeight: 400,
    captured: undefined as number | undefined,
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    setPointerCapture(pointer: number) {
      this.captured = pointer;
    },
  };
  const margin = evaluate(
    {
      value: {
        querySelector: () => pane,
        hasPointerCapture: (pointer: number) => target.captured === pointer,
        releasePointerCapture: (pointer: number) => {
          if (target.captured === pointer) target.captured = undefined;
        },
      },
    },
    { value: { pixelAspect: 2, zoom: 3 } },
    { tool: { value: "select" }, panning: { value: false } },
    {
      altHeld: { value: false },
      pointer: {
        press: () => calls.push("press"),
        drag: () => calls.push("drag"),
        release: () => calls.push("release"),
        abort: () => calls.push("abort"),
      },
    },
  ) as {
    down(event: unknown): void;
    move(event: unknown): void;
    abort?(): void;
  };
  const event = {
    button: 0,
    pointerId: 7,
    clientX: 2,
    clientY: 2,
    altKey: false,
    target: { closest: () => null },
    currentTarget: target,
  };
  margin.down(event);
  assert.equal(target.captured, 7);
  assert.equal(typeof margin.abort, "function");
  margin.abort!();
  assert.equal(target.captured, undefined);
  margin.move({ ...event, clientX: 20 });
  assert.deepEqual(calls, ["press", "abort"]);
  assert.match(pictureSource, /drag\.abort\(\);\s*margin\.abort\(\);/);
  assert.match(pictureSource, /onBeforeUnmount\(margin\.abort\)/);
});

test("workspace session turnover fences async work and clears session-owned registrations", () => {
  const refresh = section(workspaceSource, "function refresh(): void {", "function attach(): void");
  assert.ok(
    refresh.indexOf("const ticket = ++imageRefresh") < refresh.indexOf("if (!owner) return"),
    "closing without a session must invalidate imports already in flight",
  );
  assert.match(refresh, /const owner = session/);
  assert.match(refresh, /session !== owner/);
  const attach = section(workspaceSource, "function attach(): void {", "watch(gamePalette");
  assert.match(attach, /drafts\.ready[\s\S]*session === owner[\s\S]*draftChanged\(true\)/);
  assert.match(attach, /clearSessionCaches\(\)/);
  const unmount = section(workspaceSource, "onBeforeUnmount(() => {", "});\n</script>");
  assert.match(unmount, /clearSessionCaches\(\)/);
  const clearCaches = section(
    workspaceSource,
    "function clearSessionCaches(): void {",
    "function attach(): void",
  );
  assert.match(clearCaches, /nativeCache\.clear\(\)/);
  assert.match(clearCaches, /derivedText\.clear\(\)/);
  assert.match(clearCaches, /editor\.openLaunchEditor\.value = undefined/);
  assert.equal(occurrences(unmount, 'document.removeEventListener("focusin", trackGameFocus)'), 1);
  assert.equal(occurrences(unmount, 'document.removeEventListener("focusout", trackGameFocus)'), 1);
});

function deletePartHarness(flush: Promise<void>) {
  const body = stripTypeScriptTypes(
    section(workspaceSource, "async function deletePart", "function applyPartRemoval"),
  );
  const editingPaused = { value: false };
  const actionBusy = { value: false };
  const partRemovalReview = { value: undefined };
  const deleteRoomTests = { value: false };
  const editor = { error: { value: "" } };
  const applied: unknown[] = [];
  const owner = {
    workingSnapshot: () => ({
      read: () => ({ content: "present" }),
    }),
  };
  const evaluate = new Function(
    "editingPaused",
    "actionBusy",
    "partRemovalReview",
    "session",
    "writes",
    "preparePartDraftRemoval",
    "profile",
    "deleteRoomTests",
    "editor",
    "applyPartRemoval",
    `${body}; return deletePart;`,
  );
  const deletePart = evaluate(
    editingPaused,
    actionBusy,
    partRemovalReview,
    owner,
    { flush: () => flush },
    () => ({ problems: [], changes: ["delete"] }),
    { value: {} },
    deleteRoomTests,
    editor,
    (changes: unknown) => applied.push(changes),
  ) as (key: string) => Promise<void>;
  return { deletePart, actionBusy, applied };
}

test("a second delete cannot enter the same flush and apply the part twice", async () => {
  let releaseFlush!: () => void;
  const flush = new Promise<void>((resolve) => {
    releaseFlush = resolve;
  });
  const harness = deletePartHarness(flush);
  const first = harness.deletePart("picture:1");
  assert.equal(harness.actionBusy.value, true);
  const second = harness.deletePart("picture:1");
  await second;
  releaseFlush();
  await first;
  assert.equal(harness.applied.length, 1);
  assert.equal(harness.actionBusy.value, false);
});

function addHarness(viewModule: Promise<unknown>, documents: Record<string, string>) {
  const body = stripTypeScriptTypes(
    section(workspaceSource, "async function add", "let endResize"),
  ).replace('await import("../../../../src/view/view.ts")', "await viewModule");
  const editingPaused = { value: false };
  const actionBusy = { value: false };
  const editor = { error: { value: "" } };
  const edits: string[] = [];
  const opened: string[] = [];
  const evaluate = new Function(
    "editingPaused",
    "actionBusy",
    "guidedAction",
    "text",
    "nextWordGroup",
    "edit",
    "openPart",
    "occupiedProjectNumbers",
    "workingSnapshot",
    "profile",
    "editor",
    "session",
    "viewModule",
    `${body}; return add;`,
  );
  const add = evaluate(
    editingPaused,
    actionBusy,
    async () => {},
    () => undefined,
    () => 1,
    (key: string) => edits.push(key),
    (key: string) => opened.push(key),
    occupiedProjectNumbers,
    () => ({ documents: () => documents }),
    { value: { id: "2.936" } },
    editor,
    {},
    viewModule,
  ) as (group: string, option?: string) => Promise<void>;
  return { add, actionBusy, edits, opened };
}

test("adding art uses references and metadata reservations when choosing its number", async () => {
  const harness = addHarness(Promise.resolve({ buildView: () => new Uint8Array([1]) }), {
    references: JSON.stringify([{ kind: "character", target: 1 }]),
  });
  await harness.add("VIEWS");
  assert.deepEqual(harness.edits, ["view:2"]);
  assert.deepEqual(harness.opened, ["view:2"]);
  assert.equal(harness.actionBusy.value, false);
});

test("a resource add holds its busy turn across the editor module import", async () => {
  let releaseView!: (value: unknown) => void;
  const viewModule = new Promise<unknown>((resolve) => {
    releaseView = resolve;
  });
  const harness = addHarness(viewModule, {});
  const first = harness.add("VIEWS");
  assert.equal(harness.actionBusy.value, true);
  const second = harness.add("VIEWS");
  await second;
  releaseView({ buildView: () => new Uint8Array([1]) });
  await first;
  assert.equal(harness.edits.length, 1);
  assert.equal(harness.actionBusy.value, false);
});

function gamepadPollingHarness() {
  const body = stripTypeScriptTypes(
    section(playSource, "function startGamepadPolling", "watch(\n  () =>"),
  );
  const activeIntervals = new Set<number>();
  let nextInterval = 0;
  let connected = false;
  let releases = 0;
  const evaluate = new Function(
    "pollGamepad",
    "connectedGamepad",
    "releaseGamepad",
    "setInterval",
    "clearInterval",
    `let gamepadTimer = null;
    let gamepadSent = "null";
    ${body}
    return {
      updateGamepadPolling,
      timer: () => gamepadTimer,
      sendSample() { gamepadSent = "{}"; },
    };`,
  );
  const harness = evaluate(
    () => {},
    () => (connected ? { x: 0, y: 0, button1: false, button2: false } : null),
    () => releases++,
    () => {
      const id = ++nextInterval;
      activeIntervals.add(id);
      return id;
    },
    (id: number) => activeIntervals.delete(id),
  ) as {
    updateGamepadPolling(): void;
    timer(): number | null;
    sendSample(): void;
  };
  return {
    ...harness,
    connect() {
      connected = true;
    },
    disconnect() {
      connected = false;
    },
    intervals: () => activeIntervals.size,
    releases: () => releases,
  };
}

test("the gamepad poll exists only while a connected pad remains", () => {
  const harness = gamepadPollingHarness();
  harness.updateGamepadPolling();
  assert.equal(harness.intervals(), 0);
  harness.connect();
  harness.updateGamepadPolling();
  assert.equal(harness.intervals(), 1);
  harness.updateGamepadPolling();
  assert.equal(harness.intervals(), 1, "a second connection event does not stack timers");
  harness.sendSample();
  harness.disconnect();
  harness.updateGamepadPolling();
  assert.equal(harness.intervals(), 0);
  assert.equal(harness.releases(), 1, "disconnecting a pad releases its held input");
});

function touchMovementHarness() {
  const body = stripTypeScriptTypes(
    section(playSource, "function releaseTouchMovement", "function onVirtualKey"),
  );
  const state = { phase: "running", prompt: null, modal: null, waitingForKey: false };
  const directions: number[] = [];
  const keys: number[] = [];
  const evaluate = new Function(
    "state",
    "agentBlocksGame",
    "sendDirection",
    "sendKey",
    "resumeAudio",
    "DIRECTION_KEYS",
    `let touchMovementActive = false;
    ${body}
    return {
      releaseTouchMovement,
      onTouchDirection,
      active: () => touchMovementActive,
    };`,
  );
  const harness = evaluate(
    state,
    { value: false },
    (direction: number) => directions.push(direction),
    (key: number) => keys.push(key),
    () => {},
    {},
  ) as {
    releaseTouchMovement(): void;
    onTouchDirection(direction: number): void;
    active(): boolean;
  };
  return { ...harness, directions, keys };
}

test("releasing touch walking sends one stop and leaves no held direction", () => {
  const harness = touchMovementHarness();
  harness.onTouchDirection(3);
  assert.equal(harness.active(), true);
  harness.releaseTouchMovement();
  harness.releaseTouchMovement();
  assert.equal(harness.active(), false);
  assert.deepEqual(harness.directions, [3, 0]);
  const idle = touchMovementHarness();
  idle.releaseTouchMovement();
  assert.deepEqual(idle.directions, [], "an idle touch control does not pulse a stop");
});

test("play input polling follows connected gamepads and unmounting clears shell ownership", () => {
  const mounted = section(playSource, "onMounted(() => {", "onBeforeUnmount(() => {");
  assert.ok(!mounted.includes("gamepadTimer = setInterval(pollGamepad"));
  assert.match(mounted, /window\.addEventListener\("gamepadconnected", updateGamepadPolling\)/);
  assert.match(mounted, /window\.addEventListener\("gamepaddisconnected", updateGamepadPolling\)/);
  assert.match(mounted, /updateGamepadPolling\(\)/);
  const unmount = section(playSource, "onBeforeUnmount(() => {", "const screenEl = useTemplateRef");
  assert.match(unmount, /stopGamepadPolling\(\)/);
  assert.match(unmount, /window\.removeEventListener\("gamepadconnected", updateGamepadPolling\)/);
  assert.match(
    unmount,
    /window\.removeEventListener\("gamepaddisconnected", updateGamepadPolling\)/,
  );
  assert.match(
    unmount,
    /if \(bridge\.focusGameInput === focusGameInputBridge\) bridge\.focusGameInput = \(\) => \{\}/,
  );
  assert.match(
    unmount,
    /if \(bridge\.fillGameInput === fillGameInputBridge\) bridge\.fillGameInput = \(\) => \{\}/,
  );
});

test("touch walking releases on window loss, unmount and Create mode changes", () => {
  assert.match(playSource, /function releaseTouchMovement/);
  assert.match(playSource, /window\.addEventListener\("blur", releaseWindowInput\)/);
  assert.match(playSource, /document\.addEventListener\("visibilitychange", releaseWindowInput\)/);
  const unmount = section(playSource, "onBeforeUnmount(() => {", "const screenEl = useTemplateRef");
  assert.match(unmount, /releaseWindowInput\(\)/);
  assert.match(playSource, /function releaseWindowInput[\s\S]*releaseTouchMovement\(\)/);
  assert.match(
    playSource,
    /watch\(\s*\(\) => props\.inspectorDocked,\s*\(\) => \{[\s\S]*releaseTouchMovement\(\);[\s\S]*readKeyboard\(\);[\s\S]*\}/,
  );
});
