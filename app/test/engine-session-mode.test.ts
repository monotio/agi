import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { scheduler } from "node:timers/promises";
import { computed, effectScope, ref, watch, type Ref } from "vue";
import { waitUntil } from "./async.ts";
import { compileProjectDocuments } from "../../src/authoring/projectDocuments.ts";
import { writeProjectWorkspace } from "../../src/authoring/projectWorkspace.ts";
import { createContainer } from "../../src/container/container.ts";
import { requireProjectId } from "../../src/gameIdentity.ts";
import type { LlmConfig } from "../src/agent/llmClient.ts";
import type { RoomProjectOwner } from "../src/authoring/useAuthoringController.ts";
import {
  loadAuthoredGameWithHistoryLifetime,
  saveAuthoredGame,
} from "../src/project/gameStorage.ts";
import { projectSaveJournalKey, withUnownedJournal } from "../src/project/projectSaveJournal.ts";
import type { BootedGame, CachedGameData } from "../src/project/gameTypes.ts";
import type {
  PreviewLaneIdentity,
  WorkerInbound,
  WorkerOutbound,
} from "../src/worker/workerProtocol.ts";
import { installIndexedDbFixture } from "./indexedDbFixture.ts";
import { installWebLocksFixture } from "./webLocksFixture.ts";
import { onWorkerMessage as dispatchWorkerMessage } from "../src/worker/dispatch.ts";
import { gameContainer, workerHarness } from "./worker-ctx.ts";
import { createWorkspaceEditor } from "../src/shell/workspaceEditor.ts";
import { useWorkspaceSession } from "../src/studio/workspace/useWorkspaceSession.ts";
import type { RoomMapDeps } from "../src/world/useRoomMap.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import { PROFILES } from "../../src/runtime/profile.ts";

interface AuthoringDepsCapture {
  ensureProjectSession: () => Promise<{ runToken: string; closed: boolean } | null>;
  getBootedGame: () => BootedGame | null;
  setBootedGame: (game: BootedGame) => void;
  getProjectSession: () => { runToken: string; closed: boolean } | null;
}

interface HistoryViewDepsCapture {
  adoptSession: (
    game: BootedGame,
    boot: { files: Record<string, string>; profile: string; project?: { documents: unknown } },
    snapshot: unknown,
  ) => Promise<void>;
}

interface TestFaultHooks {
  authoringMode: "stub" | "fail-once" | "real";
  /** Holds the Agent's code while it downloads. */
  authoringGate: PromiseWithResolvers<void> | null;
  /** The game that was open at each call of the Agent's code. */
  agentCalls: string[];
  authoringFactoryCalls: number;
  authoringUpdateCalls: number;
  authoringDeps: AuthoringDepsCapture | null;
  prepareConversationTransferImpl: (() => Promise<undefined>) | null;
  roomAuthoringImpl: ((owner: RoomProjectOwner) => Promise<string>) | null;
  mapBuildImpl: (() => Promise<void>) | null;
  buildRoomFromMap: RoomMapDeps["buildRoomFromMap"] | null;
  referenceListCalls: string[];
  listReferencesResult: unknown[];
  historyViewDeps: HistoryViewDepsCapture | null;
  audioGate: PromiseWithResolvers<void> | null;
  audioImportStarted: boolean;
  audioConstructed: number;
  roomMapThrow: Error | null;
  /** The room of a text on the map that the project does not have. */
  unsavedText: Ref<number | undefined>;
  projectSessionGate: PromiseWithResolvers<void> | null;
  projectSessionImports: number;
  caseSeq: number;
}

const hooks: TestFaultHooks = {
  authoringMode: "stub",
  authoringGate: null,
  agentCalls: [],
  authoringFactoryCalls: 0,
  authoringUpdateCalls: 0,
  authoringDeps: null,
  prepareConversationTransferImpl: null,
  roomAuthoringImpl: null,
  mapBuildImpl: null,
  buildRoomFromMap: null,
  referenceListCalls: [],
  listReferencesResult: [],
  historyViewDeps: null,
  audioGate: null,
  audioImportStarted: false,
  audioConstructed: 0,
  roomMapThrow: null,
  unsavedText: ref(),
  projectSessionGate: null,
  projectSessionImports: 0,
  caseSeq: 0,
};

(globalThis as Record<string, unknown>)["__AGI_ENGINE_TEST_HOOKS__"] = hooks;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    if (
      resolved.url.endsWith("/app/src/authoring/useAuthoringController.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=authoring`,
      };
    }
    if (
      resolved.url.endsWith("/app/src/audio/AgiAudio.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=audio`,
      };
    }
    if (
      resolved.url.endsWith("/app/src/history/useHistoryView.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=historyView`,
      };
    }
    if (
      resolved.url.endsWith("/app/src/world/useRoomMap.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=roomMap`,
      };
    }
    if (
      resolved.url.endsWith("/app/src/project/projectSession.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=projectSession`,
      };
    }
    if (
      resolved.url.endsWith("/app/src/agent/agentLog.ts") &&
      context.parentURL?.endsWith("/app/src/engine/useEngine.ts")
    ) {
      return {
        ...resolved,
        url: `${resolved.url}?testCase=${++hooks.caseSeq}&kind=agentLog`,
      };
    }
    return resolved;
  },
  load(url, context, nextLoad) {
    const parsed = new URL(url);
    const kind = parsed.searchParams.get("kind");
    if (kind === "authoring") {
      const baseUrl = url.slice(0, url.indexOf("?"));
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const hooks = globalThis.__AGI_ENGINE_TEST_HOOKS__;
          hooks.authoringFactoryCalls++;
          if (hooks.authoringGate) await hooks.authoringGate.promise;
          if (hooks.authoringMode === "fail-once") {
            hooks.authoringMode = "stub";
            throw new Error("Transient authoring chunk fetch failure");
          }
          const real = hooks.authoringMode === "real" ? await import(${JSON.stringify(baseUrl)}) : null;
          export function useAuthoringController(deps) {
            hooks.authoringDeps = deps;
            if (real) return real.useAuthoringController(deps);
            return {
              async prepareConversationTransfer() {
                hooks.agentCalls.push("transfer in " + deps.getBootedGame()?.projectId);
                if (hooks.prepareConversationTransferImpl) return await hooks.prepareConversationTransferImpl();
                return undefined;
              },
              async updateAiConfig(_config, commit) {
                hooks.authoringUpdateCalls++;
                commit?.();
              },
              openPowerUp: async () => {},
              closePowerUp: () => {},
              submitPowerUp: async () => {
                hooks.agentCalls.push("request to " + deps.getBootedGame()?.projectId);
              },
              getSession: () => null,
              getConversationAgent: async () => {
                hooks.agentCalls.push("conversation of " + deps.getBootedGame()?.projectId);
                return null;
              },
              adoptSessionState: async () => {},
              buildRoomFromMap: async () => {
                hooks.agentCalls.push("build room in " + deps.getBootedGame()?.projectId);
                return hooks.mapBuildImpl?.();
              },
              handleRoomAuthoring: async (_req, _agent, _sendDirection, owner) =>
                (await hooks.roomAuthoringImpl?.(owner)) ?? "",
              roomAnswered: () => {},
              resetForBoot: () => {},
              stopRoomGeneration: () => {},
              retryRoomGeneration: () => {},
              stopAgent: () => {},
              continueAgent: () => {},
              discardAgent: () => {},
              getAgentRuntime: async () => null,
              listReferences: async () => {
                hooks.referenceListCalls.push("list references of " + deps.getBootedGame()?.projectId);
                return hooks.listReferencesResult;
              },
              attachRoomReference: async () => {
                hooks.agentCalls.push("attach room in " + deps.getBootedGame()?.projectId);
                return { id: "ref-room" };
              },
              attachCharacterReference: async () => {
                hooks.agentCalls.push("attach character in " + deps.getBootedGame()?.projectId);
                return { id: "ref-char" };
              },
              attachStudioReference: async () => {
                hooks.agentCalls.push("attach studio in " + deps.getBootedGame()?.projectId);
                return { id: "ref-studio" };
              },
              detachReference: async () => {
                hooks.agentCalls.push("detach reference in " + deps.getBootedGame()?.projectId);
              },
            };
          }
        `,
      };
    }
    if (kind === "audio") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const hooks = globalThis.__AGI_ENGINE_TEST_HOOKS__;
          hooks.audioImportStarted = true;
          if (hooks.audioGate) await hooks.audioGate.promise;
          export class AgiAudio {
            closed = false;
            isLocked = false;
            constructor() {
              hooks.audioConstructed++;
            }
            bindStreamNamespace() {}
            setPaused() {}
            setPauseOwner() {}
            setMuted() {}
            setMode() {}
            setAmigaRegion() {}
            stop() {}
            unlockFromGesture() {}
            useGameFiles() {}
            close() {
              this.closed = true;
              return Promise.resolve();
            }
          }
        `,
      };
    }
    if (kind === "historyView") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const hooks = globalThis.__AGI_ENGINE_TEST_HOOKS__;
          export function useHistoryView(deps) {
            hooks.historyViewDeps = deps;
            return {
              applyReport() {},
              resetHistoryView() {},
              observeBatch() {},
              expectStartOver() {},
              undoStartOver: async () => false,
              transport: null,
            };
          }
        `,
      };
    }
    if (kind === "roomMap") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const hooks = globalThis.__AGI_ENGINE_TEST_HOOKS__;
          export function useRoomMap(deps) {
            if (hooks.roomMapThrow) throw hooks.roomMapThrow;
            hooks.buildRoomFromMap = deps.buildRoomFromMap;
            return {
              select() {},
              observeFrame() {},
              unsavedText: hooks.unsavedText,
              projectImageAdmitted() {},
              resources: { value: { profile: { id: "2.936" } } },
            };
          }
        `,
      };
    }
    if (kind === "projectSession") {
      const baseUrl = url.slice(0, url.indexOf("?"));
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const hooks = globalThis.__AGI_ENGINE_TEST_HOOKS__;
          hooks.projectSessionImports++;
          if (hooks.projectSessionGate) await hooks.projectSessionGate.promise;
          export { openProjectSession } from ${JSON.stringify(baseUrl)};
        `,
      };
    }
    if (kind === "agentLog") {
      const baseUrl = url.slice(0, url.indexOf("?"));
      return {
        format: "module",
        shortCircuit: true,
        source: `export { createAgentLogger } from ${JSON.stringify(baseUrl)};`,
      };
    }
    return nextLoad(url, context);
  },
});

class FakeStorage implements Storage {
  private readonly store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.store.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

class FakeWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  readonly posted: WorkerInbound[] = [];
  terminated = false;

  constructor(_url: string | URL, _options?: WorkerOptions) {
    workers.push(this);
  }

  postMessage(msg: WorkerInbound): void {
    this.posted.push(msg);
    const handler = onWorkerMessage;
    if (handler) queueMicrotask(() => handler(this, msg));
  }

  terminate(): void {
    this.terminated = true;
  }

  emit(msg: WorkerOutbound): void {
    this.onmessage?.({ data: msg } as MessageEvent);
  }
}

const workers: FakeWorker[] = [];
let onWorkerMessage: ((worker: FakeWorker, msg: WorkerInbound) => void) | null = null;

function installBrowserGlobals(): FakeStorage {
  const storage = new FakeStorage();
  const listeners = new Map<string, Set<EventListener>>();
  const win = {
    location: { search: "", href: "http://localhost/" },
    localStorage: storage,
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event): boolean {
      for (const listener of listeners.get(event.type) ?? []) listener(event);
      return !event.defaultPrevented;
    },
  };
  Object.defineProperty(globalThis, "localStorage", { value: storage, configurable: true });
  Object.defineProperty(globalThis, "window", { value: win, configurable: true });
  Object.defineProperty(globalThis, "location", { value: win.location, configurable: true });
  Object.defineProperty(globalThis, "addEventListener", {
    value: win.addEventListener.bind(win),
    configurable: true,
  });
  Object.defineProperty(globalThis, "removeEventListener", {
    value: win.removeEventListener.bind(win),
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: {
      visibilityState: "visible",
      addEventListener() {},
      removeEventListener() {},
    },
    configurable: true,
  });
  Object.defineProperty(globalThis, "Worker", { value: FakeWorker, configurable: true });
  return storage;
}

installWebLocksFixture();
const idbRecords = installIndexedDbFixture();
installBrowserGlobals();

const { useEngine } = await import("../src/engine/useEngine.ts");

function makeAuthoredData(projectId: string): CachedGameData {
  const world = {
    rooms: { "1": { title: "Home", description: "", exits: {} } },
    facts: {},
    quests: {},
  };
  const documents = { "logic:0": "return;", "logic:1": "return;", world: JSON.stringify(world) };
  const compiled = compileProjectDocuments({
    files: Object.fromEntries(createContainer().files),
    documents,
    profileId: "2.936",
  });
  return {
    projectId: requireProjectId(projectId),
    title: "Test Adventure",
    authoredAt: "",
    files: Object.fromEntries(compiled.files()),
    words: [],
    workspace: writeProjectWorkspace(documents),
    authoringConventions: { version: 1 },
  };
}

function makeIdentity(epoch = 1): PreviewLaneIdentity {
  return {
    epoch,
    updateSerial: 0,
    buildId: "build-1",
    revision: "rev-1",
    documentId: "doc-1",
  };
}

function resetHooks(): void {
  hooks.authoringMode = "stub";
  hooks.authoringGate = null;
  hooks.agentCalls = [];
  hooks.authoringFactoryCalls = 0;
  hooks.authoringUpdateCalls = 0;
  hooks.authoringDeps = null;
  hooks.prepareConversationTransferImpl = null;
  hooks.roomAuthoringImpl = null;
  hooks.mapBuildImpl = null;
  hooks.buildRoomFromMap = null;
  hooks.referenceListCalls = [];
  hooks.listReferencesResult = [];
  hooks.historyViewDeps = null;
  hooks.audioGate = null;
  hooks.audioImportStarted = false;
  hooks.audioConstructed = 0;
  hooks.roomMapThrow = null;
  hooks.unsavedText.value = undefined;
  hooks.projectSessionGate = null;
  hooks.projectSessionImports = 0;
  workers.length = 0;
  onWorkerMessage = null;
}

async function bootCached(
  engine: ReturnType<typeof useEngine>,
  data: CachedGameData,
): Promise<void> {
  await engine.bootAuthoredGame("", dummyConfig, {
    projectId: data.projectId,
    title: data.title,
    useCached: true,
  });
}

const dummyConfig: LlmConfig = { provider: "stub", apiKey: "", model: "offline-stub" };

test("Save is safe while a project opens and flushes before the workspace watcher attaches", async () => {
  resetHooks();
  const data = makeAuthoredData("save-before-workspace-attachment");
  await saveAuthoredGame(data.projectId, data);
  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, message) => {
      if (message.type === "boot")
        worker.emit({ type: "booted", profile: "2.936", kind: "default" });
    };
    await bootCached(engine, data);
    const editor = createWorkspaceEditor(engine);
    const save = Promise.withResolvers<void>();
    const stop = scope.run(() =>
      watch(
        () => engine.state.patchTick,
        () => {
          const owner = engine.getProjectSession();
          if (!owner) return;
          stop();
          // Queue a shell Save before the pre-flush watcher observes the new owner.
          queueMicrotask(() => {
            try {
              assert.equal(workspace.session.value, null);
              owner.drafts().stage([{ key: "notes", content: "Remember the lamp." }]);
              void editor.flush.value!().then(save.resolve, save.reject);
            } catch (error) {
              save.reject(error);
            }
          });
        },
        { flush: "sync" },
      ),
    )!;
    const workspace = scope.run(() =>
      useWorkspaceSession({
        engine,
        editor,
        profile: () => PROFILES["2.936"],
        palette: computed(() => PC_APPEARANCE.palette),
        updateHooks: {},
      }),
    )!;
    assert.equal(workspace.session.value, null);
    await editor.flush.value!();
    workers.at(-1)!.emit({
      type: "booted",
      profile: "2.936",
      kind: "default",
      projectAdmission: { runToken: "save-on-open", identity: makeIdentity() },
    });
    await save.promise;
    assert.ok(workspace.session.value);
    assert.equal(workspace.text("notes"), "Remember the lamp.");
    assert.equal(editor.save.value, "Draft saved");
  } finally {
    scope.stop();
  }
});

test("after a refused Create entry, unanswered commands in Play stay out of sentence observation", async () => {
  resetHooks();
  const data = makeAuthoredData("refused-create-sentences");
  await saveAuthoredGame(data.projectId, data);
  const game = gameContainer([
    'accept.input(); if (!isset(f200)) { set(f200); get.string(s0,"Name?",20,0,10); } if (isset(f2)) { increment(v40); } return;',
  ]);
  const { ctx, control } = workerHarness(game);
  ctx.boot.createAllowed = true;
  // A Play conversation can acquire an editing lane before the player enters Create.
  dispatchWorkerMessage(ctx, { type: "projectCreate", id: 1, progressMode: "play" });
  await waitUntil(
    () => control.some((message) => message.type === "projectCreated" && !!message.grant),
    "Play editing lane opened",
  );
  ctx.fns.tickEngine();
  const question = control.find((message) => message.type === "hostRequest");
  assert.ok(question?.op === "getstring");

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, message) => {
      if (message.type === "boot") {
        worker.emit({ type: "booted", profile: "2.936", kind: "default" });
      } else if (
        message.type === "projectCreate" ||
        message.type === "observeSentences" ||
        message.type === "pause"
      ) {
        const start = control.length;
        dispatchWorkerMessage(ctx, message);
        for (const reply of control.slice(start)) worker.emit(reply);
      }
    };
    await bootCached(engine, data);
    await engine.openPowerUp(dummyConfig);
    assert.equal(control.findLast((message) => message.type === "paused")?.paused, true);
    assert.equal(await engine.setProjectMode("create"), false);
    assert.match(engine.state.entryProblem, /finish the game's question/i);
    assert.equal(engine.state.powerUp.open, true);
    assert.equal(
      control.findLast((message) => message.type === "paused")?.paused,
      true,
      "the open Agent keeps Play paused after Create is refused",
    );
    engine.closePowerUp();
    await Promise.resolve();
    assert.equal(control.findLast((message) => message.type === "paused")?.paused, false);
    dispatchWorkerMessage(ctx, {
      type: "hostAnswer",
      id: question.id,
      generation: question.generation,
      response: "Ada",
    });
    dispatchWorkerMessage(ctx, { type: "input", text: "unanswered in play" });
    ctx.fns.tickEngine();
    assert.equal(ctx.run.engine!.vars[40], 1, "the running game processed the command");
    assert.deepEqual(
      control.filter((message) => message.type === "missedSentence").map((message) => message.text),
      [],
    );
  } finally {
    scope.stop();
  }
});

test("only the Agent's pause lets a game that has not begun show its first room", async () => {
  for (const [opener, room] of [
    ["Agent", 1],
    ["dialog", 0],
  ] as const) {
    resetHooks();
    const data = makeAuthoredData(`first-room-behind-${opener}`);
    await saveAuthoredGame(data.projectId, data);
    const { ctx } = workerHarness(
      gameContainer(["if(equaln(v0,0)){new.room(1);}return;", "return;"]),
    );
    const scope = effectScope();
    try {
      const engine = scope.run(() => useEngine(() => {}))!;
      onWorkerMessage = (worker, message) => {
        if (message.type === "boot")
          worker.emit({ type: "booted", profile: "2.936", kind: "default" });
        else if (message.type === "pause") dispatchWorkerMessage(ctx, message);
      };
      await bootCached(engine, data);
      if (opener === "Agent") void engine.openPowerUp(dummyConfig);
      else engine.pauseEngine(opener);
      await waitUntil(() => ctx.run.cycle.paused, "the page paused the game");
      ctx.fns.hostTick();
      assert.equal(ctx.run.engine!.vars[0], room, opener);
    } finally {
      scope.stop();
    }
  }
});

for (const project of ["live", "idle"] as const) {
  test(`a parked room keeps its ${project} project when Create is refused`, async () => {
    resetHooks();
    const data = makeAuthoredData(`${project}-room-during-create`);
    await saveAuthoredGame(data.projectId, data);
    const scope = effectScope();
    try {
      const engine = scope.run(() => useEngine(() => {}))!;
      const createQuery = Promise.withResolvers<number>();
      onWorkerMessage = (worker, msg) => {
        if (msg.type === "boot") {
          worker.emit({
            type: "booted",
            profile: "2.936",
            kind: "default",
          });
        } else if (msg.type === "projectCreate") createQuery.resolve(msg.id);
      };
      await bootCached(engine, data);
      const game = engine.getBootedGame();
      assert.ok(game?.authoredGame);
      assert.equal(engine.getProjectSession(), null);
      const enteringCreate = engine.setProjectMode("create");
      const queryId = await createQuery.promise;
      const worker = workers.at(-1)!;
      if (project === "live") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "live-room", identity: makeIdentity() },
        });
        await waitUntil(
          () => engine.getProjectSession() !== null,
          "live project opened during Create",
        );
      }
      const ownedSession = engine.getProjectSession();
      const roomStarted = Promise.withResolvers<void>();
      hooks.roomAuthoringImpl = async (owner) => {
        roomStarted.resolve();
        const session = typeof owner.session === "function" ? await owner.session() : owner.session;
        return session === ownedSession && owner.current(session) && engine.getBootedGame() === game
          ? "Room created"
          : "";
      };
      worker.emit({ type: "hostRequest", generation: 1, id: 1, op: "room", context: { room: 2 } });
      if (project === "live") await roomStarted.promise;
      worker.emit({
        type: "projectCreated",
        id: queryId,
        reason: "Finish the game's question, then open Create.",
      });
      assert.equal(await enteringCreate, false);
      await waitUntil(
        () => worker.posted.some((msg) => msg.type === "hostAnswer"),
        "the parked room answered",
      );
      assert.deepEqual(
        worker.posted.find((msg) => msg.type === "hostAnswer"),
        {
          type: "hostAnswer",
          generation: 1,
          id: 1,
          response: "Room created",
        },
      );
      assert.equal(engine.getProjectSession(), ownedSession);
    } finally {
      scope.stop();
    }
  });
}

test("a World map room waits for the project that Create opens, and Create does not wait for it", async () => {
  resetHooks();
  const data = makeAuthoredData("map-room-after-project");
  await saveAuthoredGame(data.projectId, data);
  const modules = Promise.withResolvers<void>();
  hooks.projectSessionGate = modules;
  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") worker.emit({ type: "booted", profile: "2.936", kind: "default" });
      else if (msg.type === "projectCreate")
        worker.emit({
          type: "projectCreated",
          id: msg.id,
          grant: { runToken: "map-room", identity: makeIdentity() },
        });
    };
    await bootCached(engine, data);
    const finished = Promise.withResolvers<void>();
    const buildsIn: unknown[] = [];
    hooks.mapBuildImpl = async () => {
      buildsIn.push(engine.getProjectSession());
      await finished.promise;
    };
    const entering = engine.setProjectMode("create");
    await waitUntil(() => hooks.projectSessionImports > 0, "the project began to open");
    const built = hooks.buildRoomFromMap!(2, 1);
    for (let turn = 0; turn < 50; turn++) await scheduler.yield();
    assert.deepEqual(buildsIn, []);
    modules.resolve();
    await waitUntil(() => buildsIn.length > 0, "the room never started");
    assert.equal(await entering, true);
    assert.ok(engine.getProjectSession());
    assert.deepEqual(buildsIn, [engine.getProjectSession()]);
    finished.resolve();
    await built;
  } finally {
    modules.resolve();
    scope.stop();
  }
});

test("disposing the engine during project opening leaves no project session", async () => {
  resetHooks();
  const data = makeAuthoredData("dispose-during-project-open");
  await saveAuthoredGame(data.projectId, data);
  const scope = effectScope();
  const gate = Promise.withResolvers<void>();
  hooks.projectSessionGate = gate;
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "disposed-run", identity: makeIdentity() },
        });
      }
    };
    await bootCached(engine, data);
    await waitUntil(() => hooks.projectSessionImports > 0, "project opening started");
    const enteringCreate = engine.setProjectMode("create");
    scope.stop();
    gate.resolve();
    assert.equal(await enteringCreate, false);
    assert.equal(engine.getProjectSession(), null);
  } finally {
    gate.resolve();
    scope.stop();
  }
});

test("Blocker 1: a retired conversation opening cannot replace the session installed by history adoption", async () => {
  resetHooks();
  const data = makeAuthoredData("blocker-1-race");
  await saveAuthoredGame(data.projectId, data);
  const scope2 = effectScope();
  try {
    const engine = scope2.run(() => useEngine(() => {}))!;
    await engine.setProjectMode("create");
    const held: { id: number; worker: FakeWorker }[] = [];
    let calls = 0;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
        return;
      }
      if (msg.type === "projectCreate") {
        calls++;
        if (calls === 1) {
          held.push({ id: msg.id, worker });
        } else {
          worker.emit({
            type: "projectCreated",
            id: msg.id,
            grant: { runToken: "adopted", identity: makeIdentity(2) },
          });
        }
        return;
      }
      if (msg.type === "previewUpdateStatus") {
        worker.emit({
          type: "previewUpdateStatus",
          id: msg.id,
          runToken: "adopted",
          current: makeIdentity(2),
          transaction: null,
        });
        return;
      }
      if (msg.type === "previewUpdate") {
        worker.emit({
          type: "previewUpdateResult",
          id: msg.id,
          runToken: "adopted",
          status: "committed",
          expected: msg.expected,
          current: {
            epoch: msg.expected.epoch,
            updateSerial: msg.expected.updateSerial + 1,
            buildId: msg.candidate.buildId,
            revision: msg.candidate.revision,
            ...(msg.candidate.documentId !== undefined
              ? { documentId: msg.candidate.documentId }
              : {}),
          },
          patchGeneration: 1,
        });
      }
    };

    await bootCached(engine, data);
    await engine.getConversationAgent();
    assert.ok(hooks.authoringDeps);
    assert.ok(hooks.historyViewDeps);

    const retiredOpening = hooks.authoringDeps.ensureProjectSession();
    await waitUntil(() => held.length === 1, "first projectCreate query in flight");

    const booted = engine.getBootedGame()!;
    const bootFiles = Object.fromEntries(
      Object.entries(data.files).map(([name, bytes]) => [
        name,
        Buffer.from(bytes).toString("base64"),
      ]),
    );
    await hooks.historyViewDeps.adoptSession(
      booted,
      { files: bootFiles, profile: "2.936", project: { documents: data.workspace! } },
      null,
    );
    assert.equal(engine.getProjectSession()?.runToken, "adopted");

    // Now release the stale projectCreate #1 reply carrying "retired".
    held[0]!.worker.emit({
      type: "projectCreated",
      id: held[0]!.id,
      grant: { runToken: "retired", identity: makeIdentity(1) },
    });
    const retiredResult = await retiredOpening;
    assert.equal(retiredResult, null, "retired opening must return null after resetSession");
    assert.equal(
      engine.getProjectSession()?.runToken,
      "adopted",
      "retired conversation opening must not overwrite the history-adopted session",
    );
  } finally {
    scope2.stop();
  }
});

test("Blocker 2: an aborted replacement never reports closed previous session A as open to a joiner", async () => {
  resetHooks();
  const data = makeAuthoredData("blocker-2-aborted-replacement");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-A", identity: makeIdentity(1) },
        });
        return;
      }
      if (msg.type === "projectCreate") {
        worker.emit({
          type: "projectCreated",
          id: msg.id,
          grant: { runToken: "run-B", identity: makeIdentity(2) },
        });
      }
    };

    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "session opened");
    const sessionA = engine.getProjectSession();
    assert.ok(sessionA, "session A should be open");
    assert.equal(sessionA.runToken, "run-A");

    // Hold projectSession import while two callers open replacement run-B.
    hooks.projectSessionGate = Promise.withResolvers<void>();
    const importsBefore = hooks.projectSessionImports;
    const worker = workers.at(-1)!;
    // Caller 1 starts opening run-B via projectBooted admission.
    worker.emit({
      type: "booted",
      profile: "2.936",
      kind: "default",
      projectAdmission: { runToken: "run-B", identity: makeIdentity(2) },
    });
    await waitUntil(() => hooks.projectSessionImports > importsBefore, "run-B opening started");

    // Caller 2 joins the in-flight run-B open via setProjectMode("create").
    const joiner = engine.setProjectMode("create");
    await scheduler.yield();

    // Mark the game behind storage while run-B is still opening, then release the gate.
    engine.getBootedGame()!.behindStorage = true;
    hooks.projectSessionGate.resolve();
    const joinerResult = await joiner;
    assert.equal(joinerResult, false, "joiner must not succeed on an aborted replacement");
    const current = engine.getProjectSession();
    assert.ok(
      current === null || !current.closed,
      "active session after aborted replacement must not be a closed session",
    );

    // Eject and verify previous session A's journal lock was released (not leaked on abort).
    await engine.ejectGame({ abandonUnsaved: true, abandonHistory: true });
    let recoveredJournal = false;
    await withUnownedJournal(projectSaveJournalKey(data.projectId, "run-A"), () => {
      recoveredJournal = true;
    });
    assert.equal(
      recoveredJournal,
      true,
      "withUnownedJournal must acquire A's journal lock after aborting replacement B",
    );
  } finally {
    scope.stop();
  }
});

test("Medium 2b: ensureProjectSession never returns closed session A while replacement B is held", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-2b-ensure-closed-a");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-A", identity: makeIdentity(1) },
        });
        return;
      }
      if (msg.type === "exportFiles") {
        worker.emit({ type: "exportFiles", id: msg.id, files: data.files });
      }
    };

    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "session A opened");
    await engine.getConversationAgent();
    assert.ok(hooks.authoringDeps);
    assert.equal(engine.getProjectSession()?.runToken, "run-A");

    // Hold replacement B's import so session A's epoch is superseded (closed === true).
    hooks.projectSessionGate = Promise.withResolvers<void>();
    const importsBefore = hooks.projectSessionImports;
    workers.at(-1)!.emit({
      type: "booted",
      profile: "2.936",
      kind: "default",
      projectAdmission: { runToken: "run-B", identity: makeIdentity(2) },
    });
    await waitUntil(() => hooks.projectSessionImports > importsBefore, "run-B opening started");

    // Calling ensureProjectSession while B is held must NOT return closed run-A.
    const ensuredPromise = hooks.authoringDeps.ensureProjectSession();
    await scheduler.yield();
    hooks.projectSessionGate.resolve();
    const ensured = await ensuredPromise;
    assert.ok(ensured !== null, "ensureProjectSession should settle on the live replacement B");
    assert.equal(ensured.runToken, "run-B", "must return live run-B, not closed run-A");
    assert.equal(ensured.closed, false, "returned session must not be closed");
  } finally {
    scope.stop();
  }
});

test("Medium 2c: getConversationAgent waits for held replacement B instead of attaching to closed session A", async () => {
  resetHooks();
  hooks.authoringMode = "real";
  const data = makeAuthoredData("medium-2c-real-agent-replacement");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-A", identity: makeIdentity(1) },
        });
        return;
      }
      if (msg.type === "exportFiles") {
        worker.emit({ type: "exportFiles", id: msg.id, files: data.files });
      }
    };

    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "session A opened");
    const agentA = await engine.getConversationAgent();
    assert.ok(agentA !== null, "initial Agent should attach to session A");

    // Start replacement B on the same worker and hold B's session import.
    hooks.projectSessionGate = Promise.withResolvers<void>();
    const importsBefore = hooks.projectSessionImports;
    workers.at(-1)!.emit({
      type: "booted",
      profile: "2.936",
      kind: "default",
      projectAdmission: { runToken: "run-B", identity: makeIdentity(2) },
    });
    await waitUntil(() => hooks.projectSessionImports > importsBefore, "run-B opening started");

    // While B is opening, getProjectSession() must return null (never closed A).
    assert.equal(
      engine.getProjectSession(),
      null,
      "getProjectSession must return null while replacement B is opening",
    );

    // Calling getConversationAgent() while B is held must wait for B rather than returning A's closed agent.
    let agentSettled = false;
    const agentPromise = engine.getConversationAgent().then((agent) => {
      agentSettled = true;
      return agent;
    });
    await scheduler.yield();
    await scheduler.yield();
    assert.equal(
      agentSettled,
      false,
      "getConversationAgent must wait for replacement B instead of returning A's closed agent",
    );

    hooks.projectSessionGate.resolve();
    const agentB = await agentPromise;
    assert.ok(agentB !== null, "Agent should attach to live replacement B");
    assert.equal(engine.getProjectSession()?.runToken, "run-B");
    assert.equal(engine.getProjectSession()?.closed, false);

    // Calling ask() on agentB must not reject with "The project session was closed."
    await assert.doesNotReject(agentB.ask("What room am I in?"), /The project session was closed/);
  } finally {
    scope.stop();
  }
});

for (const [name, ask] of [
  ["opening the Agent", (engine) => engine.getConversationAgent()],
  ["a request to the Agent", (engine) => engine.submitPowerUp("Paint a tree")],
  [
    "a conversation on its way to Create",
    (engine) => {
      const game = engine.getBootedGame()!;
      Object.assign(game, { installed: true, authoredGame: undefined, historyLifetime: "life" });
      return engine.setProjectMode("create");
    },
  ],
] satisfies [string, (engine: ReturnType<typeof useEngine>) => Promise<unknown>][])
  test(`${name} never reaches the next game when the player leaves before the Agent has loaded`, async () => {
    resetHooks();
    hooks.authoringGate = Promise.withResolvers<void>();
    const left = makeAuthoredData("left-before-agent-loaded");
    const next = makeAuthoredData("opened-after-leaving");
    await saveAuthoredGame(left.projectId, left);
    await saveAuthoredGame(next.projectId, next);

    const scope = effectScope();
    try {
      const engine = scope.run(() => useEngine(() => {}))!;
      onWorkerMessage = (worker, msg) => {
        if (msg.type === "boot")
          worker.emit({
            type: "booted",
            profile: "2.936",
            kind: "default",
            projectAdmission: { runToken: `run-${workers.length}`, identity: makeIdentity(1) },
          });
        if (msg.type === "exportFiles")
          worker.emit({ type: "exportFiles", id: msg.id, files: left.files });
      };
      await bootCached(engine, left);
      const asked = ask(engine).catch(() => null);
      await waitUntil(() => hooks.authoringFactoryCalls > 0, "the Agent's code is on its way");
      await engine.ejectGame({ abandonUnsaved: true, abandonHistory: true });
      await bootCached(engine, next);
      assert.equal(engine.getBootedGame()?.projectId, next.projectId);

      hooks.authoringGate.resolve();
      await asked;
      // This call waits for the same code, so the earlier one has gone on by now.
      await engine.listReferences();
      assert.deepEqual(hooks.agentCalls, []);
    } finally {
      scope.stop();
    }
  });

const dummyDecoded = {
  width: 1,
  height: 1,
  rgba: new Uint8ClampedArray(4),
  mime: "image/png",
  bytes: new Uint8Array([0]),
};

for (const [name, ask, check] of [
  [
    "building a room from the World map",
    () => hooks.buildRoomFromMap!(2, 1),
    async (settled: Promise<unknown>) => {
      assert.equal(await settled, undefined);
    },
  ],
  [
    "listing reference art",
    (engine: ReturnType<typeof useEngine>) => {
      hooks.listReferencesResult = [{ id: "next-game-ref" }];
      return engine.listReferences();
    },
    async (settled: Promise<unknown>) => {
      assert.deepEqual(await settled, []);
      assert.deepEqual(hooks.referenceListCalls, []);
    },
  ],
  [
    "attaching a room reference",
    (engine: ReturnType<typeof useEngine>) => engine.attachRoomReference(dummyDecoded, 2, "Castle"),
    async (settled: Promise<unknown>) => {
      await assert.rejects(settled, /The game changed/);
    },
  ],
  [
    "attaching a character reference",
    (engine: ReturnType<typeof useEngine>) =>
      engine.attachCharacterReference(
        [{ decoded: dummyDecoded, facing: "right" }],
        { poses: 1, celHeight: 32, symmetric: false },
        0,
        "Hero",
      ),
    async (settled: Promise<unknown>) => {
      await assert.rejects(settled, /The game changed/);
    },
  ],
  [
    "attaching a studio reference",
    (engine: ReturnType<typeof useEngine>) =>
      engine.attachStudioReference(dummyDecoded, { kind: "room", num: 2 }, "Background"),
    async (settled: Promise<unknown>) => {
      await assert.rejects(settled, /The game changed/);
    },
  ],
  [
    "detaching a reference",
    (engine: ReturnType<typeof useEngine>) => engine.detachReference("ref-1"),
    async (settled: Promise<unknown>) => {
      await assert.rejects(settled, /The game changed/);
    },
  ],
] satisfies [
  string,
  (engine: ReturnType<typeof useEngine>) => Promise<unknown>,
  (settled: Promise<unknown>) => Promise<void>,
][])
  test(`${name} never lands in the next game when the player switches games before the Agent has loaded`, async () => {
    resetHooks();
    hooks.authoringGate = Promise.withResolvers<void>();
    const left = makeAuthoredData("left-before-work-lands");
    const next = makeAuthoredData("next-game-stays-clean");
    await saveAuthoredGame(left.projectId, left);
    await saveAuthoredGame(next.projectId, next);

    const scope = effectScope();
    try {
      const engine = scope.run(() => useEngine(() => {}))!;
      onWorkerMessage = (worker, msg) => {
        if (msg.type === "boot")
          worker.emit({
            type: "booted",
            profile: "2.936",
            kind: "default",
            projectAdmission: { runToken: `run-${workers.length}`, identity: makeIdentity(1) },
          });
        if (msg.type === "exportFiles")
          worker.emit({ type: "exportFiles", id: msg.id, files: left.files });
      };
      await bootCached(engine, left);
      const started = ask(engine);
      // Avoid unhandled rejection warnings before we assert on `started`.
      started.catch(() => {});
      await waitUntil(() => hooks.authoringFactoryCalls > 0, "the Agent's code is on its way");
      await engine.ejectGame({ abandonUnsaved: true, abandonHistory: true });
      await bootCached(engine, next);
      assert.equal(engine.getBootedGame()?.projectId, next.projectId);

      hooks.authoringGate.resolve();
      await check(started);
      assert.deepEqual(hooks.agentCalls, []);
    } finally {
      hooks.authoringGate?.resolve();
      scope.stop();
    }
  });

test("building a room from the World map stops when the game changes while its project is still opening", async () => {
  resetHooks();
  hooks.projectSessionGate = Promise.withResolvers<void>();
  const left = makeAuthoredData("left-during-project-open");
  const next = makeAuthoredData("next-after-project-open");
  await saveAuthoredGame(left.projectId, left);
  await saveAuthoredGame(next.projectId, next);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot")
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: `run-${workers.length}`, identity: makeIdentity(1) },
        });
    };
    await bootCached(engine, left);
    await waitUntil(() => hooks.projectSessionImports > 0, "left project began opening");
    const build = hooks.buildRoomFromMap!(2, 1);
    await scheduler.yield();
    await engine.ejectGame({ abandonUnsaved: true, abandonHistory: true });
    hooks.projectSessionGate.resolve();
    hooks.projectSessionGate = null;
    await bootCached(engine, next);
    assert.equal(await build, undefined);
    assert.deepEqual(hooks.agentCalls, []);
  } finally {
    hooks.projectSessionGate?.resolve();
    scope.stop();
  }
});

test("Medium 3: replacing an open real ProjectSession disposes previous session A exactly once", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-3-single-dispose");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-A", identity: makeIdentity(1) },
        });
        return;
      }
      if (msg.type === "projectCreate") {
        worker.emit({
          type: "projectCreated",
          id: msg.id,
          grant: { runToken: "run-B", identity: makeIdentity(2) },
        });
      }
    };

    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "session opened");
    const sessionA = engine.getProjectSession();
    assert.ok(sessionA);
    assert.equal(sessionA.runToken, "run-A");

    let disposeCalls = 0;
    const origDispose = sessionA.dispose.bind(sessionA);
    sessionA.dispose = () => {
      disposeCalls++;
      origDispose();
    };

    const switched = await engine.setProjectMode("create");
    assert.equal(switched, true);
    assert.equal(engine.getProjectSession()?.runToken, "run-B");
    assert.equal(disposeCalls, 1, "previous session A must be disposed exactly once, not twice");
  } finally {
    scope.stop();
  }
});

test("Medium 4a: rejecting prepareConversationTransfer rolls back mode, sets entryProblem, and clears transfer status", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-4a-catalog");
  await saveAuthoredGame(data.projectId, data);
  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
      }
    };
    await bootCached(engine, data);
    await engine.getConversationAgent();
    // Shape the live booted game as an installed catalog game without authoredGame yet.
    const booted = engine.getBootedGame()!;
    hooks.authoringDeps!.setBootedGame({
      ...booted,
      installed: true,
      authoredGame: undefined,
      historyLifetime: "catalog-life",
    });

    hooks.prepareConversationTransferImpl = async () => {
      throw new Error("Conversation transfer failed");
    };

    const ok = await engine.setProjectMode("create");
    assert.equal(ok, false);
    assert.ok(engine.state.entryProblem.length > 0, "entryProblem must explain the failure");
    assert.doesNotMatch(
      engine.state.status,
      /Finishing the current conversation/,
      "transfer status must be cleared on failure",
    );
    assert.equal(engine.state.conversationTransitioning, false);
    assert.deepEqual(
      workers.at(-1)?.posted.findLast((message) => message.type === "observeSentences"),
      {
        type: "observeSentences",
        enabled: false,
      },
    );
  } finally {
    scope.stop();
  }
});

test("Medium 4b: same-worker remix via authoring controller setBootedGame during transfer completes Create transition", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-4b-catalog");
  const remixData = makeAuthoredData("medium-4b-remix");
  await saveAuthoredGame(data.projectId, data);
  await saveAuthoredGame(remixData.projectId, remixData);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
        return;
      }
      if (msg.type === "projectCreate") {
        worker.emit({
          type: "projectCreated",
          id: msg.id,
          grant: { runToken: "remix-run", identity: makeIdentity(1) },
        });
      }
    };

    await bootCached(engine, data);
    await engine.getConversationAgent();
    const booted = engine.getBootedGame()!;
    hooks.authoringDeps!.setBootedGame({
      ...booted,
      installed: true,
      authoredGame: undefined,
      historyLifetime: "catalog-life",
    });

    const savedRemix = (await loadAuthoredGameWithHistoryLifetime(remixData.projectId))!;
    hooks.prepareConversationTransferImpl = async () => {
      const current = hooks.authoringDeps!.getBootedGame()!;
      hooks.authoringDeps!.setBootedGame({
        ...current,
        installed: false,
        projectId: remixData.projectId,
        authoredGame: savedRemix.data,
        historyLifetime: savedRemix.lifetime,
      });
      return undefined;
    };

    const ok = await engine.setProjectMode("create");
    assert.equal(ok, true, "same-worker remix during transfer should complete Create transition");
    assert.equal(engine.getProjectSession()?.runToken, "remix-run");
    assert.doesNotMatch(engine.state.status, /Finishing the current conversation/);
    assert.deepEqual(
      workers.at(-1)?.posted.findLast((message) => message.type === "observeSentences"),
      { type: "observeSentences", enabled: true },
    );
  } finally {
    scope.stop();
  }
});

test("Medium 4d: failed transfer after same-worker remix still rolls back to Play, sets entryProblem, and clears transfer status", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-4d-catalog");
  const remixData = makeAuthoredData("medium-4d-remix");
  await saveAuthoredGame(data.projectId, data);
  await saveAuthoredGame(remixData.projectId, remixData);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
      }
    };

    await bootCached(engine, data);
    await engine.getConversationAgent();
    const booted = engine.getBootedGame()!;
    hooks.authoringDeps!.setBootedGame({
      ...booted,
      installed: true,
      authoredGame: undefined,
      historyLifetime: "catalog-life",
    });

    const savedRemix = (await loadAuthoredGameWithHistoryLifetime(remixData.projectId))!;
    hooks.prepareConversationTransferImpl = async () => {
      const current = hooks.authoringDeps!.getBootedGame()!;
      hooks.authoringDeps!.setBootedGame({
        ...current,
        installed: false,
        projectId: remixData.projectId,
        authoredGame: savedRemix.data,
        historyLifetime: savedRemix.lifetime,
      });
      throw new Error("Transfer failed after same-worker remix");
    };

    const ok = await engine.setProjectMode("create");
    assert.equal(ok, false);
    assert.ok(engine.state.entryProblem.length > 0, "entryProblem must be set on failed transfer");
    assert.doesNotMatch(
      engine.state.status,
      /Finishing the current conversation/,
      "transfer status must be cleared on failure after remix",
    );
    // Verify mode rolled back to Play: opening PowerUp in Play pauses the engine (Create never pauses).
    await engine.openPowerUp(dummyConfig);
    assert.equal(engine.state.paused, true, "engine must have rolled back to Play mode");
  } finally {
    scope.stop();
  }
});

test("Medium 4e: switching back to Play during a held transfer clears the transfer status", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-4e-catalog");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
        return;
      }
      if (msg.type === "projectPlay" && msg.id !== undefined) {
        worker.emit({ type: "projectPlayed", id: msg.id, ok: true });
      }
    };

    await bootCached(engine, data);
    await engine.getConversationAgent();
    const booted = engine.getBootedGame()!;
    hooks.authoringDeps!.setBootedGame({
      ...booted,
      installed: true,
      authoredGame: undefined,
      historyLifetime: "catalog-life",
    });

    const transferGate = Promise.withResolvers<undefined>();
    let transferStarted = false;
    hooks.prepareConversationTransferImpl = () => {
      transferStarted = true;
      return transferGate.promise;
    };

    const enteringCreate = engine.setProjectMode("create");
    await waitUntil(() => transferStarted, "conversation transfer started");
    assert.match(engine.state.status, /Finishing the current conversation/);

    const returnedToPlay = await engine.setProjectMode("play");
    assert.equal(returnedToPlay, true);
    assert.equal(await enteringCreate, false);
    assert.doesNotMatch(
      engine.state.status,
      /Finishing the current conversation/,
      "Play switch must clear the retired transfer status",
    );
    transferGate.resolve(undefined);
    await scheduler.yield();
  } finally {
    scope.stop();
  }
});

test("Medium 4c: worker-query rejection on Play path after close resolves false without escaping", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-4c-play-reject");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-create", identity: makeIdentity(1) },
        });
        return;
      }
      // Deliberately hold projectPlay query so ejectGame drains and rejects it.
    };

    await engine.setProjectMode("create");
    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "session opened");

    const returningToPlay = engine.setProjectMode("play");
    await waitUntil(
      () => workers.at(-1)!.posted.some((m) => m.type === "projectPlay"),
      "projectPlay query posted",
    );
    await engine.ejectGame({ abandonUnsaved: true, abandonHistory: true });

    const ok = await returningToPlay;
    assert.equal(ok, false, "post-close projectPlay rejection must resolve false, not throw");
    assert.equal(
      engine.state.returnProblem,
      "",
      "stale post-close failure must not set returnProblem",
    );
  } finally {
    scope.stop();
  }
});

test("the ways out of an unbuilt room stay when Play is chosen while the project opens, until the room is built", async () => {
  resetHooks();
  const data = makeAuthoredData("unbuilt-room-while-opening");
  await saveAuthoredGame(data.projectId, data);
  const opening = Promise.withResolvers<void>();
  hooks.projectSessionGate = opening;
  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    let current: PreviewLaneIdentity = makeIdentity();
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "run-create", identity: current },
        });
      } else if (msg.type === "projectPlay" && msg.id !== undefined) {
        worker.emit({
          type: "projectPlayed",
          id: msg.id,
          ok: false,
          reason: "Room 3 needs a LOGIC. Choose Restart to play from the beginning.",
          unbuiltRoom: 3,
        });
      } else if (msg.type === "previewUpdateStatus") {
        worker.emit({
          type: "previewUpdateStatus",
          id: msg.id,
          runToken: "run-create",
          current,
          transaction: null,
        });
      } else if (msg.type === "previewUpdate") {
        const expected = current;
        const { buildId, revision, documentId } = msg.candidate;
        current = {
          ...expected,
          updateSerial: expected.updateSerial + 1,
          buildId,
          revision,
          documentId: documentId!,
        };
        worker.emit({
          type: "previewUpdateResult",
          id: msg.id,
          runToken: "run-create",
          status: "committed",
          expected,
          current,
          patchGeneration: 1,
        });
      }
    };
    const entering = engine.setProjectMode("create");
    await bootCached(engine, data);
    await entering;
    await waitUntil(() => hooks.projectSessionImports > 0, "the project began to open");

    assert.equal(await engine.setProjectMode("play"), false);
    assert.equal(engine.state.returnRoom, 3);
    opening.resolve();
    await waitUntil(() => engine.getProjectSession() !== null, "the project opened");
    assert.equal(engine.state.returnRoom, 3, "opening the project built nothing");
    assert.match(engine.state.returnProblem, /Room 3/);

    const update = (room: number) =>
      engine.getProjectSession()!.update([{ key: `logic:${room}`, content: "return;" }], false);
    assert.equal((await update(2)).status, "committed");
    assert.equal(engine.state.returnRoom, 3, "another room was built");
    assert.equal((await update(3)).status, "committed");
    assert.equal(engine.state.returnRoom, null, "the room is there, so Play may ask again");
    assert.equal(engine.state.returnProblem, "");
  } finally {
    scope.stop();
  }
});

test("Medium 5: retrying AI settings after a failed authoring load still updates the running game controller", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-5-ai-retry");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
      }
    };

    await bootCached(engine, data);
    hooks.authoringMode = "fail-once";

    // Trigger authoring controller load (e.g. opening Agent), which fails transiently.
    await engine.openPowerUp(dummyConfig);
    assert.equal(hooks.authoringFactoryCalls, 1);

    // Retry saving AI settings: must retry loading the authoring controller rather than taking the Home fast path.
    let commits = 0;
    await engine.updateAiConfig({ provider: "stub", apiKey: "", model: "updated-model" }, () => {
      commits++;
    });
    assert.equal(hooks.authoringFactoryCalls, 2, "must retry authoring controller load");
    assert.equal(
      hooks.authoringUpdateCalls,
      1,
      "running game controller.updateAiConfig must be called on retry",
    );
    assert.equal(commits, 1);
  } finally {
    scope.stop();
  }
});

test("Medium 6a: disposing engine scope during audio import never caches a closed AgiAudio or triggers unhandled rejections for fire-and-forget resumeAudio", async () => {
  resetHooks();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const scope = effectScope();
    const engine = scope.run(() => useEngine(() => {}))!;
    hooks.audioGate = Promise.withResolvers<void>();

    // Mirror fire-and-forget gesture callers like CatalogPanel.vue:91 (no .catch()).
    void engine.resumeAudio();
    await waitUntil(() => hooks.audioImportStarted, "audio import started");
    scope.stop();
    hooks.audioGate.resolve();
    await scheduler.yield();
    await scheduler.yield();

    assert.deepEqual(
      unhandled,
      [],
      "fire-and-forget resumeAudio racing scope dispose must not produce an unhandled rejection",
    );
    assert.equal(hooks.audioConstructed, 0, "disposed engine must not construct a closed AgiAudio");
    assert.equal(engine.audio, null, "audio must remain null after teardown");
    assert.equal(engine.roomMap, null);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("Medium 6b: storage exception during roomMap construction does not publish historyView and retries cleanly", async () => {
  resetHooks();
  const data = makeAuthoredData("medium-6b-atomic-prepare");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot") {
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
        });
      }
    };

    hooks.roomMapThrow = new Error("Storage unavailable during map construction");
    await bootCached(engine, data);
    assert.equal(engine.state.phase, "error", "boot should fail when map construction throws");
    assert.equal(
      engine.historyView,
      undefined,
      "historyView must not be published when roomMap construction fails",
    );
    assert.equal(engine.roomMap, null);

    // Retry after storage recovers: all prepared controllers publish cleanly.
    hooks.roomMapThrow = null;
    await bootCached(engine, data);
    assert.equal(engine.state.phase, "running");
    assert.ok(engine.historyView, "historyView publishes on clean retry");
    assert.ok(engine.roomMap, "roomMap publishes on clean retry");
  } finally {
    scope.stop();
  }
});

test("Minor 7: a circular queued log entry does not drop later queued entries or restart sequence numbers", async () => {
  resetHooks();
  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    const circular: Record<string, unknown> = {};
    circular["self"] = circular;

    engine.logAgent("log", "first-valid");
    engine.logAgent("log", "bad-circular", circular);
    engine.logAgent("log", "second-valid");
    await engine.prepareAgentLog();

    await waitUntil(() => engine.state.agentLog.length >= 2, "queued valid entries drained");
    engine.logAgent("log", "third-valid");
    await waitUntil(() => engine.state.agentLog.length >= 3, "third entry logged");

    const details = engine.state.agentLog.map((e) => e.detail);
    const seqs = engine.state.agentLog.map((e) => e.seq);
    assert.deepEqual(
      details,
      ["first-valid", "second-valid", "third-valid"],
      "valid entries after a throwing queued entry must survive",
    );
    assert.deepEqual(
      seqs,
      [1, 3, 4],
      "sequence numbers must stay strictly monotonic without restarting at 1",
    );
  } finally {
    scope.stop();
  }
});

test("rewind keeps the project's latest plan without recording plan edits on the tape", async (t) => {
  resetHooks();
  const data = makeAuthoredData("plan-tape");
  await saveAuthoredGame(data.projectId, data);
  const scope = effectScope();
  t.after(() => scope.stop());
  const engine = scope.run(() => useEngine(() => {}))!;
  onWorkerMessage = (worker, message) => {
    if (message.type === "boot")
      worker.emit({
        type: "booted",
        profile: "2.936",
        kind: "default",
        projectAdmission: { runToken: "plan", identity: makeIdentity() },
      });
    if (message.type === "projectCreate")
      worker.emit({
        type: "projectCreated",
        id: message.id,
        grant: { runToken: "rewound", identity: makeIdentity(2) },
      });
  };
  await bootCached(engine, data);
  await waitUntil(() => engine.getProjectSession() !== null, "project session opened");
  const session = engine.getProjectSession()!;
  await session.ready;
  const posted = workers.at(-1)!.posted;
  const start = posted.length;
  const before = String(session.model.capture().read("world")!.content);
  const after = before.replace("Home", "Garden");
  await session.update([{ key: "world", content: after }]);
  await session.undo();
  await session.redo();
  assert.equal(session.saveStatus().state, "pending");
  await session.flush();
  const files = Object.fromEntries(
    Object.entries(data.files).map(([name, bytes]) => [
      name,
      Buffer.from(bytes).toString("base64"),
    ]),
  );
  const recorded = { ...session.model.capture().documents() };
  delete recorded["world"];
  const documents = writeProjectWorkspace(recorded);
  await hooks.historyViewDeps!.adoptSession(
    engine.getBootedGame()!,
    { files, profile: "2.936", project: { documents } },
    undefined,
  );
  const rewound = engine.getProjectSession()!;
  assert.equal(rewound.runToken, "rewound");
  assert.equal(rewound.model.capture().read("world")?.content, after);
  assert.equal(posted.slice(start).filter((message) => message.type === "authoring").length, 0);
});

test("Play exposes refused project save state, Retry, Discard and beforeunload without Create mounted", async (t) => {
  resetHooks();
  const data = makeAuthoredData("play-save-engine");
  await saveAuthoredGame(data.projectId, data);

  const scope = effectScope();
  try {
    const engine = scope.run(() => useEngine(() => {}))!;
    let identity = makeIdentity();
    onWorkerMessage = (worker, msg) => {
      if (msg.type === "boot")
        worker.emit({
          type: "booted",
          profile: "2.936",
          kind: "default",
          projectAdmission: { runToken: "play-save-run", identity },
        });
      else if (msg.type === "previewUpdateStatus")
        worker.emit({
          type: "previewUpdateStatus",
          id: msg.id,
          runToken: "play-save-run",
          current: identity,
          transaction: null,
        });
      else if (msg.type === "previewUpdate") {
        identity = {
          epoch: msg.expected.epoch,
          updateSerial: msg.expected.updateSerial + 1,
          buildId: msg.candidate.buildId,
          revision: msg.candidate.revision,
          ...(msg.candidate.documentId !== undefined
            ? { documentId: msg.candidate.documentId }
            : {}),
        };
        worker.emit({
          type: "previewUpdateResult",
          id: msg.id,
          runToken: "play-save-run",
          status: "committed",
          expected: msg.expected,
          current: identity,
          patchGeneration: identity.updateSerial,
        });
      }
    };
    await bootCached(engine, data);
    await waitUntil(() => engine.getProjectSession() !== null, "project session opened");
    const session = engine.getProjectSession()!;
    await session.ready;

    const asksBeforeLeaving = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };

    assert.equal(engine.projectSave.value.state, "saved");
    assert.equal(asksBeforeLeaving(), false);

    // Refuse IndexedDB project writes so the next project commit fails to store.
    const storageRefuses = (refuses: boolean) => {
      if (refuses)
        idbRecords.set = () => {
          throw new DOMException("Full storage", "QuotaExceededError");
        };
      else Reflect.deleteProperty(idbRecords, "set");
    };
    t.after(() => storageRefuses(false));
    storageRefuses(true);

    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Play agent change", [
        { key: "notes", content: "Saved from Play Retry" },
      ]),
      label: "Play agent change",
      origin: "agent",
      author: "agent",
    });
    await assert.rejects(engine.flushProject(), /Could not save\. Retry/);

    assert.equal(engine.projectSave.value.state, "failed");
    assert.equal(asksBeforeLeaving(), true);

    storageRefuses(false);
    await engine.flushProject();

    assert.equal(engine.projectSave.value.state, "saved");
    assert.equal(asksBeforeLeaving(), false);

    const stored = await loadAuthoredGameWithHistoryLifetime(data.projectId);
    assert.ok(stored);
    assert.equal(
      JSON.stringify(stored.data.workspace).includes("Saved from Play Retry"),
      true,
      "Retry persisted the Play change to IndexedDB",
    );

    // A text on the map that clashes with another change is work that leaving would lose.
    hooks.unsavedText.value = 2;
    assert.equal(asksBeforeLeaving(), true);
    await assert.rejects(
      engine.flushProject(),
      /What you typed for Room 2 on the map is not saved\. Open that room and try again\./,
    );
    hooks.unsavedText.value = undefined;
    assert.equal(asksBeforeLeaving(), false);
    await engine.flushProject();

    // Discard without Create mounted clears the session's recovery journal too.
    storageRefuses(true);
    await session.submit({
      proposal: session.model.propose(session.model.capture(), "Discarded change", [
        { key: "notes", content: "Never keep this" },
      ]),
      label: "Discarded change",
      origin: "agent",
      author: "agent",
    });
    await assert.rejects(engine.flushProject(), /Could not save\. Retry/);
    assert.equal(asksBeforeLeaving(), true);
    const journalKey = projectSaveJournalKey(data.projectId, "play-save-run");
    assert.ok(localStorage.getItem(journalKey), "recovery journal exists before discard");
    await engine.discardProject();
    assert.equal(localStorage.getItem(journalKey), null, "discard removes the recovery journal");
    assert.equal(engine.projectSave.value.pending, false);
    assert.notEqual(engine.projectSave.value.state, "failed");
    assert.equal(asksBeforeLeaving(), false);
  } finally {
    scope.stop();
  }
});
