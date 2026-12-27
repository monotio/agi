/** The Create workspace of one stored game in one page of `browserPages.ts`. */
import { computed, effectScope, onScopeDispose, reactive, watch, type EffectScope } from "vue";
import type { ProjectContent } from "../../src/authoring/projectContent.ts";
import type { ProjectId } from "../../src/gameIdentity.ts";
import { PROFILES } from "../../src/runtime/profile.ts";
import type { EngineApi } from "../src/engine/engineContext.ts";
import type { BootedGame, CachedGameData } from "../src/project/gameTypes.ts";
import type { ProjectSession } from "../src/project/projectSession.ts";
import { PC_APPEARANCE } from "../src/render/appearance.ts";
import type { PreviewUpdateOutcome } from "../src/worker/workerProtocol.ts";
import type * as storageModule from "../src/project/gameStorage.ts";
import type * as sessionModule from "../src/project/projectSession.ts";
import type * as transactionModule from "../src/project/projectTransaction.ts";
import type * as journalModule from "../src/project/projectSaveJournal.ts";
import type * as publicationModule from "../src/engine/projectPublication.ts";
import type * as editorModule from "../src/shell/workspaceEditor.ts";
import type * as workspaceModule from "../src/studio/workspace/useWorkspaceSession.ts";
import type { Browser, BrowserPage, Profile } from "./browserPages.ts";

const MODULES = {
  storage: "project/gameStorage.ts",
  sessions: "project/projectSession.ts",
  transactions: "project/projectTransaction.ts",
  journals: "project/projectSaveJournal.ts",
  publication: "engine/projectPublication.ts",
  editors: "shell/workspaceEditor.ts",
  workspaces: "studio/workspace/useWorkspaceSession.ts",
} as const;
interface PageModules {
  storage: typeof storageModule;
  sessions: typeof sessionModule;
  transactions: typeof transactionModule;
  journals: typeof journalModule;
  publication: typeof publicationModule;
  editors: typeof editorModule;
  workspaces: typeof workspaceModule;
}

interface OpenGame {
  readonly game: BootedGame;
  readonly session: ProjectSession;
  readonly editor: ReturnType<PageModules["editors"]["createWorkspaceEditor"]>;
  readonly project: ReturnType<PageModules["workspaces"]["useWorkspaceSession"]>;
  readonly state: { otherTab: boolean; staleTab: boolean; patchTick: number };
  readonly close: () => void;
}

export async function createWorkspacePage(
  browser: Browser,
  copy: number,
  published?: (project: ProjectId, documents: Readonly<Record<string, ProjectContent>>) => void,
) {
  const page: BrowserPage = browser.createPage(copy);
  const modules = Object.fromEntries(
    await Promise.all(
      Object.entries(MODULES).map(async ([name, path]) => [name, await page.load(path)]),
    ),
  ) as unknown as PageModules;
  // Loaded ahead: a module read from disk would answer outside the virtual clock.
  await Promise.all(
    [
      "project/projectSessionCore.ts",
      "project/projectWorkingImage.ts",
      "project/projectHistoryStorage.ts",
      "project/projectWorkspaceSource.ts",
    ].map((path) => page.load(path)),
  );
  let opened: OpenGame | undefined;
  const pause = (ms: number) => new Promise<void>((done) => browser.after(ms, done));

  async function open(projectId: ProjectId): Promise<OpenGame> {
    const flush = async () => {
      if (opened && !opened.state.staleTab) await opened.session.flush();
    };
    await flush();
    const stored = await modules.storage.loadAuthoredGameWithHistoryLifetime(projectId);
    if (!stored?.lifetime) throw new Error(`The game ${projectId} is gone.`);
    // As in `takeOver`: the open game may have changed since the first save.
    await flush();
    if (!page.alive) throw new Error("This page is closed");
    opened?.close();
    const runToken = `run-${browser.random().toString(36).slice(2)}`;
    let game: BootedGame = {
      installed: false,
      title: stored.data.title,
      revision: stored.data.library!.revision,
      files: stored.data.files,
      words: stored.data.words,
      projectId,
      historyLifetime: stored.lifetime,
      authoredGame: stored.data,
    };
    modules.transactions.hydrateAuthoring(
      game,
      stored.data.authoringState,
      stored.data.workspace ?? null,
    );
    const state = reactive({
      phase: "running",
      status: "",
      patchTick: 0,
      worldTick: 0,
      copyCreated: null,
      profile: "2.936",
      otherTab: false,
      staleTab: false,
      modal: null,
      waitingForKey: false,
    });
    let closed = false;
    const current = () => page.alive && !closed && !game.behindStorage;
    const admitted = async (): Promise<PreviewUpdateOutcome> => {
      await pause(browser.random() * 120);
      return { status: "committed", expected: null, current: null, patchGeneration: 1 };
    };
    const session = modules.sessions.openProjectSession({
      data: stored.data,
      lifetime: stored.lifetime,
      admission: { runToken, admit: admitted, reenter: admitted, restart: admitted },
      current,
      ...modules.publication.createProjectPublication({
        getGame: () => game,
        setGame: (next) => (game = next),
        state: state as never,
        current,
        progressOwnership: { acquire: async () => {}, close() {} },
        autosaveController: { reset() {}, flushAutosave: async () => true } as never,
        hook: { autosave: -1 },
        publishHook() {},
        useGameFiles() {},
        admitted() {},
      }),
      saved(data: Pick<CachedGameData, "authoringState" | "workspace">) {
        if (current())
          modules.transactions.advanceAuthoring(game, data.authoringState, data.workspace);
      },
      changed() {
        if (current()) state.status = session?.saveStatus().message ?? "";
      },
    });
    session.subscribe(() => published?.(projectId, session.model.capture().documents()));
    const quiet = modules.transactions.watchProjectWrites({
      getBootedGame: () => game,
      onBehindStorage() {
        session.stopWrites();
        state.staleTab = true;
      },
      onRemoved: () => session.stopWrites("removed"),
    });
    const engine = {
      state,
      currentGame: () => game,
      getBootedGame: () => game,
      getProjectSession: () => (closed ? null : session),
      currentCycle: computed(() => undefined),
      roomMap: {
        currentRoom: computed(() => 1),
        resources: computed(() => ({
          profile: PROFILES["2.936"],
          scans: new Map(),
          shared: new Set(),
          picture: new Set(),
        })),
        graph: computed(() => ({ nodes: [] })),
        analysisStatus: computed(() => "ready"),
      },
      acquireRuntimePauseLease: async () => ({ release() {} }),
    } as unknown as EngineApi;
    const editor = modules.editors.createWorkspaceEditor(engine);
    const scope: EffectScope = effectScope();
    const project = scope.run(() => {
      const warnBeforeUnload = (event: BeforeUnloadEvent) => {
        event.preventDefault();
        event.returnValue = "";
      };
      watch(
        () => editor.pendingChanges.value,
        (unsaved) => {
          if (typeof window === "undefined") return;
          if (unsaved) window.addEventListener("beforeunload", warnBeforeUnload);
          else window.removeEventListener("beforeunload", warnBeforeUnload);
        },
        { immediate: true, flush: "sync" },
      );
      onScopeDispose(() => {
        if (typeof window !== "undefined")
          window.removeEventListener("beforeunload", warnBeforeUnload);
      });
      return modules.workspaces.useWorkspaceSession({
        engine,
        editor,
        profile: () => PROFILES["2.936"],
        palette: computed(() => PC_APPEARANCE.palette),
        updateHooks: {
          armRun: () => pause(browser.random() * 60),
          runSelectedLaunch: () => pause(browser.random() * 60),
        },
      });
    })!;
    editor.actionRoom.value = 1;
    editor.actionRoomName.value = "Room 1";
    const mounted: OpenGame = {
      game,
      session,
      editor,
      project,
      state,
      close() {
        if (closed) return;
        closed = true;
        quiet();
        session.dispose();
        scope.stop();
        if (opened === mounted) opened = undefined;
      },
    };
    opened = mounted;
    await session.ready;
    await session.drafts().ready;
    return mounted;
  }
  return {
    storage: modules.storage,
    get opened() {
      return opened;
    },
    get alive() {
      return page.alive;
    },
    async start(projectId: ProjectId, store?: Profile): Promise<OpenGame> {
      page.start(store);
      return open(projectId);
    },
    /** Read the game again from storage in the same page. */
    open,
    asksBeforeLeaving: page.asksBeforeLeaving,
    /** Work kept aside for the person after its save was refused for good. */
    recoveries: (projectId: ProjectId, store: Profile) =>
      modules.journals.readProjectSaveRecoveries(asStorage(store), projectId).map(({ raw }) => raw),
    /** End the page: `close` gives it the last write a closing tab has, `crash` gives none. */
    async stop(kind: "close" | "crash"): Promise<void> {
      if (kind === "close") page.hide();
      const last = opened;
      page.stop();
      last?.close();
      await browser.settle();
    },
  };
}
export type WorkspacePage = Awaited<ReturnType<typeof createWorkspacePage>>;

function asStorage({ values }: Profile): Storage {
  return {
    get length() {
      return values.size;
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
  } as Storage;
}
