<script setup lang="ts">
import { numberedLabel, numberedSlot } from "../../src/logic/numberedLabels.ts";
import { useProjectLabels } from "./shell/useProjectLabels.ts";
import { VOCABULARY } from "../../src/vocabulary.ts";
import GameHeader from "./shell/GameHeader.vue";
import WalkthroughBar from "./walkthrough/WalkthroughBar.vue";
import {
  createWorkspaceEditor,
  provideWorkspaceEditor,
  readSavedTabs,
} from "./shell/workspaceEditor.ts";
import { createCommandRegistry } from "./shell/commands/commandRegistry.ts";
import { emptyCommandContext, provideCommands } from "./shell/commands/commandContext.ts";
import UiButton from "./ui/UiButton.vue";
import UiDialog from "./ui/UiDialog.vue";
import UiToast from "./ui/UiToast.vue";
import UiChip from "./ui/UiChip.vue";
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onMounted,
  onUnmounted,
  ref,
  useTemplateRef,
  watch,
} from "vue";
import { useEngine, type AutosaveRecord } from "./engine/useEngine.ts";
import { HistoryUnsavedError } from "./engine/useGameLifecycle.ts";
import { MODEL_OPTIONS } from "../../src/agent/modelEffort.ts";
import { loadAuthoredGame, reconcileGameIndex } from "./project/gameStorage.ts";
import type { ProjectId } from "./project/gameTypes.ts";
import { useGameKeys } from "./play/useGameKeys.ts";

import { provideEngine } from "./engine/engineContext.ts";
import { createShellBridge, provideShellBridge } from "./shell/shellBridge.ts";
import { createAiSettings, provideAiSettings } from "./settings/useAiSettings.ts";
import { createGameLibrary, provideGameLibrary } from "./library/useGameLibrary.ts";
import { createPresentation, providePresentation } from "./play/usePresentation.ts";
import { readCrtAmount } from "./settings/crtPreference.ts";
import SetupPanel from "./home/SetupPanel.vue";
import { emptyProject, followEmptyProjectRoute } from "./home/emptyProjectRoute.ts";
import StartOverNote from "./play/StartOverNote.vue";
import OtherTabNotice from "./shell/OtherTabNotice.vue";
import { createFullscreenController } from "./play/fullscreen.ts";
import {
  displayAspect,
  fullscreenViewportLayout,
  gameAspectStyle,
  nextViewportLayout,
  type ViewportLayout,
} from "./play/viewportLayout.ts";
import type { DownloadKind } from "./library/downloadName.ts";
import { createShell, provideShell } from "./shell/useShell.ts";
import {
  arriveRoute,
  clearRoute,
  isGameRoute,
  leaveRoute,
  PAGE_STAYS_EVENTS,
  pageLeaves,
  pageStays,
  parseGameHash,
  showRoute,
} from "./shell/shellRoute.ts";
import { createPlayAgentOpening } from "./shell/playAgentOpening.ts";
import { createCreateWorkspace, provideCreateWorkspace } from "./shell/useCreateWorkspace.ts";
import { useCreateMode } from "./shell/useCreateMode.ts";
import { createInspector, provideInspector } from "./inspector/useInspector.ts";
import { referenceUpload } from "./references/referenceUploadState.ts";
import { registerSaveBeforeReload } from "./shell/staleVersion.ts";

const AgentLogPanel = defineAsyncComponent(() => import("./authoring/AgentLogPanel.vue"));
const RoomGenerationOverlay = defineAsyncComponent(
  () => import("./authoring/RoomGenerationOverlay.vue"),
);
const AiSettingsDialog = defineAsyncComponent(() => import("./settings/AiSettings.vue"));
const SoundPreview = defineAsyncComponent(() => import("./authoring/SoundPreview.vue"));
const PlayArea = defineAsyncComponent(() => import("./play/PlayArea.vue"));
const ReferenceUpload = defineAsyncComponent(() => import("./references/ReferenceUpload.vue"));
const AgentDrawer = defineAsyncComponent(() => import("./agent/AgentDrawer.vue"));
const ProjectRestartNotice = defineAsyncComponent(
  () => import("./project/ProjectRestartNotice.vue"),
);
const CreateKeyboard = defineAsyncComponent(() => import("./shell/commands/CreateKeyboard.vue"));
const testMode = import.meta.env.MODE === "test";
const touchControls = ref(
  localStorage.getItem("monotio_agi.touchControls") === "on" ||
    (localStorage.getItem("monotio_agi.touchControls") !== "off" &&
      matchMedia("(any-pointer: coarse)").matches),
);
/** The height a keyboard leaves. Two fingers that zoom the page leave it as it is. */
function visibleHeight(): number {
  const visual = window.visualViewport;
  return visual ? Math.round(visual.height * visual.scale) : window.innerHeight;
}
const viewport = ref(nextViewportLayout(null, window.innerWidth, visibleHeight()));
watch(touchControls, (enabled) => {
  localStorage.setItem("monotio_agi.touchControls", enabled ? "on" : "off");
  viewport.value = nextViewportLayout(null, window.innerWidth, visibleHeight(), {
    virtualKeyboard: enabled,
  });
});
// Display fixtures start crisp; an explicit preference also exercises CRT.
const crtAmount = ref(readCrtAmount(localStorage, testMode ? 0 : 1));

// A 320×200 frame filled a 4:3 monitor, so its pixels stood taller than
// wide; square pixels are the other choice. Display only: the frame, clicks
// and screenshots are 320×200 either way.
const originalAspect = ref<boolean>(
  testMode
    ? localStorage.getItem("monotio_agi.originalAspect") === "on"
    : localStorage.getItem("monotio_agi.originalAspect") !== "off",
);
watch(originalAspect, (on) =>
  localStorage.setItem("monotio_agi.originalAspect", on ? "on" : "off"),
);

const presentation = createPresentation();
providePresentation(presentation);
const { gpuBackend, debugOpen } = presentation;
const appRootEl = useTemplateRef("appRootEl");
const playArea = useTemplateRef("playArea");

watch(crtAmount, (amount) => localStorage.setItem("monotio_agi.crtAmount", String(amount)));

function onMenuHashChange(): void {
  if (location.hash === "#create-adventure") shellBridge.openCreateSection(false);
}

const engine = useEngine(
  (frame) => {
    presentation.present(frame);
    engine.observeMapFrame(frame);
  },
  {
    flushWorkspace: async () => {
      await workspaceEditor.flush.value?.();
    },
    discardWorkspace: () => workspaceEditor.discard.value?.(),
    onPromptType: (text) => {
      playArea.value?.handlePromptType(text);
    },
    onScreenReset: () => presentation.forgetFrame(),
    onAppearance: (id, files, pcDisplay) => presentation.setProfile(id, files, pcDisplay),
  },
);
provideEngine(engine);
const labels = useProjectLabels(engine);
provideInspector(createInspector(engine, presentation));

// The map's graph code loads only when the player opens it — never on boot.
const WorldMap = defineAsyncComponent(() => import("./world/WorldMap.vue"));
const CreateWorkspace = defineAsyncComponent(
  () => import("./studio/workspace/CreateWorkspace.vue"),
);
const mapOpen = computed(() => engine.roomMap?.open.value ?? false);
// A modal can swallow the keyup of a held direction; release it on open.
watch(mapOpen, (isOpen) => {
  if (isOpen) releaseMovement();
});
const {
  state,
  resumeAudio,
  discoverGames,
  startWalkthrough,
  stopWalkthrough,
  releaseAgentAudioPreviews,
  resumeFromRecord,
  flushAutosave,
  lastAutosaveRecord,
  shutdownEngine,
} = engine;

const shellBridge = createShellBridge();
provideShellBridge(shellBridge);
function openPowerUp(mode?: "ask" | "remix"): void {
  if (mode !== undefined) state.powerUp.mode = mode;
  void engine.openPowerUp(ai.llmConfig());
}
const playAgent = createPlayAgentOpening(() => openPowerUp("ask"));
// Other Agent surfaces can open or close the drawer directly through the engine.
watch(() => state.powerUp.open, playAgent.cancel, { flush: "sync" });
shellBridge.togglePowerUp = (mode) => {
  if (mode === "ask" && shell.mode.value === "play" && !state.powerUp.open) {
    playAgent.toggle();
    return;
  }
  playAgent.cancel();
  if (state.powerUp.open) {
    engine.closePowerUp();
    shellBridge.focusGameInput();
  } else openPowerUp(mode);
};
shellBridge.openAsk = () => {
  if (state.powerUp.open) return;
  if (shell.mode.value === "play") playAgent.requestOpen();
  else openPowerUp("ask");
};
const aiSettingsDialog = useTemplateRef("aiSettingsDialog");
const ai = createAiSettings(engine, {
  dialog: aiSettingsDialog,
  releaseMovement,
  createButtonEl: () => shellBridge.createButtonEl(),
  agentInputEl: () => shellBridge.agentInputEl(),
});
provideAiSettings(ai);
const {
  taskBudget,
  aiSettings,
  aiSettingsSaving,
  aiSettingsError,
  aiSettingsNote,
  applyAiSettings,
  removeAiKey,
  onAiSettingsClosed,
  llmConfig,
} = ai;

const lib = createGameLibrary(engine, ai, shellBridge);
provideGameLibrary(lib);
const { exportBusy, exportRefusal } = lib;

/** A phone held upright: Create is one view-only sheet instead of two docks. */
const phone = computed(() => touchControls.value && viewport.value.height >= viewport.value.width);
const workspaceEditor = createWorkspaceEditor(engine);
watch(workspaceEditor.pendingChanges, (v) => (engine.workspacePending.value = v), {
  flush: "sync",
});
provideWorkspaceEditor(workspaceEditor);
/** The Create docks' tabs and folds (shell/useCreateWorkspace.ts). */
const workspace = createCreateWorkspace({
  panelDock: (id) => workspaceEditor.panelDock(id),
  viewOnly: () => phone.value,
  // Under the game the list takes no width from the Agent.
  compactAgent: () =>
    state.powerUp.open &&
    viewport.value.width >= 601 &&
    viewport.value.width < 1440 &&
    !workspaceEditor.besideGame.value,
  agentOpen: () => state.powerUp.open,
  parts: {
    open: workspaceEditor.partsOpen,
    focus: workspaceEditor.focus,
    phone: () => workspaceEditor.phoneFrame.value,
  },
});
provideCreateWorkspace(workspace);
/** Play or Create for the loaded game; the URL names both (shell/shellRoute.ts). */
const shell = createShell({
  engine,
  bridge: shellBridge,
  librarySource: (projectId) =>
    lib.savedGames.value.find((game) => game.projectId === projectId)?.library?.source,
  initialMode: parseGameHash(location.hash)?.mode ?? "play",
});
provideShell(shell);
shellBridge.openAgentPrompt = (prompt) => {
  workspaceEditor.agentPrefill.value = { text: prompt, readOnly: false };
  shell.openRemix();
  workspace.showPanel("agent");
};
engine.setProjectMode(shell.mode.value);
const creating = computed(() => state.phase === "running" && shell.mode.value === "create");
// Full screen hides `.play-bar` intentionally for immersion (players exit via
// Esc or the strip button to reach top-bar tools) while keeping dialogs inside
// `.app-container`. Reconcile post-exit resizes when browser chrome returns.
let beforeFullscreen: ViewportLayout | null = null;
const fullscreen = createFullscreenController({
  doc: document,
  getTarget: () => appRootEl.value,
  isAllowed: () => state.phase === "running" && !creating.value,
  onChange: (active) => {
    shellBridge.fullscreen.value = active;
    const base =
      active && beforeFullscreen !== null && beforeFullscreen.width === viewport.value.width
        ? beforeFullscreen
        : viewport.value;
    beforeFullscreen = null;
    viewport.value = fullscreenViewportLayout(base, active, window.innerWidth, visibleHeight());
  },
});
shellBridge.fullscreenSupported = fullscreen.supported;
shellBridge.toggleFullscreen = () => {
  if (!fullscreen.active) beforeFullscreen = viewport.value;
  void fullscreen.toggle().finally(() => {
    beforeFullscreen = null;
  });
};
watch(
  () => state.phase === "running" && !creating.value,
  () => {
    void fullscreen.reconcile();
  },
  { flush: "sync" },
);
const playAreaShown = computed(
  () =>
    !creating.value ||
    !workspaceEditor.selected.value ||
    (workspaceEditor.phoneFrame.value
      ? workspaceEditor.phonePlaytest.value
      : !workspaceEditor.focus.value),
);
watch(
  () => state.phase,
  (phase) => {
    if (phase === "loading") {
      // Load the surface alongside the worker. The async component owns mount and errors.
      void import("./play/PlayArea.vue").catch(() => {});
    }
  },
);
/** CRT is a Play presentation; editing always shows the crisp frame. */
const crtShown = computed(() => (creating.value ? 0 : crtAmount.value));
watch(crtShown, (amount) => presentation.setCrtAmount(amount));
const createKeyboard = useTemplateRef("createKeyboard");
const commands = createCommandRegistry(
  () => createKeyboard.value?.context() ?? emptyCommandContext(),
);
provideCommands(commands);
async function exportWorkspaceGame(kind: DownloadKind): Promise<void> {
  try {
    await lib.onExportAgiZip(true, kind);
  } catch (cause) {
    exportRefusal.value = cause instanceof Error ? cause.message : String(cause);
  }
}
watch(
  () => state.phase,
  (phase) => {
    if (phase === "idle") workspaceEditor.reset();
  },
);
const { onDockKey } = useCreateMode({
  state,
  workspace,
  roomMap: () => engine.roomMap,
  creating,
  phone,
  debugOpen,
  gameInput: () => playArea.value?.inputEl,
});
const { onKeydown: onGlobalKeydown, onKeyup: onGlobalKeyup } = useGameKeys({
  engine,
  creating: () => creating.value,
  playArea: () => playArea.value,
  // Workspace keys reach MAIN only while the game zone owns focus.
  intercept: (ev) => {
    if (onDockKey(ev)) return true;
    if (creating.value)
      return createKeyboard.value?.blocksGame(ev) ?? ev.target !== playArea.value?.inputEl;
    if (
      state.phase === "running" &&
      (ev.metaKey || ev.ctrlKey) &&
      !ev.altKey &&
      !ev.shiftKey &&
      !ev.isComposing &&
      ev.key.toLowerCase() === "i" &&
      !(ev.target instanceof Element && ev.target.closest("dialog[open]")) &&
      !(
        (state.powerUp.mode === "room" && state.powerUp.open) ||
        state.recording.active ||
        state.historyView.active
      )
    ) {
      ev.preventDefault();
      if (!ev.repeat) shell.toggleAsk();
      return true;
    }
    if (
      ev.key === "Escape" &&
      !ev.isComposing &&
      !(ev.target instanceof Element && ev.target.closest("dialog[open]")) &&
      playAgent.cancel()
    ) {
      ev.preventDefault();
      return true;
    }
    return false;
  },
});
/**
 * Developer activity is off the page everywhere: Settings → Advanced opens
 * it as a dialog.
 */
const activitySheetOpen = ref(false);
function openDeveloperActivity(): void {
  activitySheetOpen.value = true;
}
shellBridge.openDeveloperActivity = openDeveloperActivity;
// Reload after a release (shell/staleVersion.ts) stores the work first.
registerSaveBeforeReload(async () => {
  const room = engine.unsavedRoom();
  if (room === "waiting")
    throw new Error(
      "The next room is waiting for you. Finish or discard it, then try Reload again.",
    );
  if (state.powerUp.busy || room)
    throw new Error("The agent is still working. Try Reload when it finishes.");
  await engine.flushProject();
  if (state.phase !== "running") return;
  // As Exit does: the game waits while its position and its play history are stored. At a
  // moment the game cannot save its position the last save point stays, and the history holds
  // what was played since; without either, Reload stays. The game then plays on.
  engine.pauseEngine("reload");
  try {
    const { status } = await engine.flushAutosaveDetailed(2000);
    if (status === "storage_failure")
      throw new Error("Browser storage could not save your progress.");
    if (status === "timeout") throw new Error("Saving took too long. Try Reload again.");
    await engine.sealHistory();
    if (status === "not_checkpointable" && state.historyBlocked) throw new HistoryUnsavedError();
    // Create stays open during the waits above, so an edit may have come after the first save.
    await engine.flushProject();
  } catch (error) {
    engine.resumeEngine("reload");
    if (!(error instanceof HistoryUnsavedError)) throw error;
    throw new Error(
      "This session's rewind timeline could not be saved. Try Reload again, or reload the page yourself to leave without the timeline.",
      { cause: error },
    );
  }
});
async function restartPlay(): Promise<void> {
  if (await engine.setProjectMode("play", true)) shell.setMode("play");
}
/** The LOGIC to name over the game while a pass that never returns holds it. */
const repeating = computed(() => {
  const logic = engine.repeatingLogic.value;
  return logic === null || state.historyView.active
    ? null
    : { key: `logic:${logic}`, name: numberedSlot("logic", logic) };
});
const repeatingOpen = computed(
  () =>
    !workspaceEditor.phoneFrame.value && workspaceEditor.selected.value === repeating.value?.key,
);
async function restartRepeatingGame(): Promise<void> {
  try {
    await lib.onStartOver();
  } catch (error) {
    if (!(error instanceof HistoryUnsavedError)) throw error;
    state.entryProblem = error.message;
  }
}
let modeChange = 0;
let claimKeyboard = false;
let modeKeyboard = false;
/** Gives the game the keyboard, unless the player went to a menu, a dialog or a field meanwhile. */
function focusGameIfFree(fromMode: boolean, before: Element | null = null): void {
  const focused = document.activeElement;
  if (
    focused &&
    focused !== document.body &&
    focused !== before &&
    !(fromMode && focused.closest('[role="radiogroup"][aria-label="Mode"]'))
  )
    return;
  playArea.value?.focusInput();
}
watch(shell.mode, async (mode, previous) => {
  // A room that waits on its card belongs to this run, and Play starts another one.
  if (mode === "play" && engine.unsavedRoom() === "waiting" && shellBridge.roomKeepsGame()) {
    shell.setMode(previous);
    return;
  }
  const change = ++modeChange;
  const focusedBefore = document.activeElement;
  playAgent.retire();
  releaseMovement();
  const game = engine.getBootedGame();
  const transition = engine.setProjectMode(mode);
  // The mode change validates the worker at acknowledgement. The queued click
  // also needs the same shell mode and game when that promise settles.
  const committed =
    mode === "play"
      ? await playAgent.follow(
          transition,
          () =>
            change === modeChange &&
            shell.mode.value === "play" &&
            state.phase === "running" &&
            !state.leaving &&
            !state.powerUp.open &&
            engine.getBootedGame() === game,
        )
      : await transition;
  if (!committed) {
    if (change === modeChange) shell.setMode(previous);
    return;
  }
  if (change !== modeChange) return;
  // A cold return enables input when its opening LOGIC finishes.
  if (mode === "play" && !state.powerUp.open && !touchControls.value) {
    claimKeyboard = !state.inputReady;
    modeKeyboard = claimKeyboard;
    if (!claimKeyboard) nextTick(() => focusGameIfFree(true, focusedBefore));
  }
});
// A game that starts from the keyboard (Enter on a Play button) takes the
// keyboard once its input line first accepts text: the button that had
// focus left with the menu. Focus another control or a dialog holds (the
// profile picker, AI settings) stays where it is.
watch(
  () => [state.phase, state.inputReady] as const,
  ([phase, ready], previous) => {
    if (phase !== "running") {
      claimKeyboard = false;
      modeKeyboard = false;
      return;
    }
    if (previous?.[0] !== "running") claimKeyboard = !touchControls.value;
    if (!claimKeyboard || !ready) return;
    claimKeyboard = false;
    const fromMode = modeKeyboard;
    modeKeyboard = false;
    void nextTick(() => {
      if (!state.walkthrough.active) focusGameIfFree(fromMode);
    });
  },
);
// A walkthrough owns the stage and its own #watch route: it plays in Play.
watch(
  () => state.walkthrough.active,
  (active) => {
    if (active) shell.reset();
  },
);

/** Where Back or Forward went while a game was opening; followed as soon as the game runs. */
let movedTo: string | null = null;
let openingRoute = false;

function followInGame(hash: string): void {
  if (isGameRoute(hash)) {
    shell.followRoute(hash);
    return;
  }
  // The game stays open, and in the address, until its work is saved.
  shell.markRoute();
  shellBridge.leaveGame();
}

/** Back and Forward between Home, Play and Create. */
async function onPopState(): Promise<void> {
  const cameHome = arriveRoute();
  if (state.phase === "loading" || (state.phase === "idle" && openingRoute)) {
    if (!cameHome) movedTo = location.hash;
    return;
  }
  if (state.phase === "idle" && followUnsupportedProjectRoute()) {
    clearPlayHash();
    return;
  }
  if (state.phase === "idle" && (await followEmptyProjectRoute())) return;
  if (state.phase === "running") followInGame(location.hash);
  else if (state.phase === "idle" && isGameRoute(location.hash)) {
    const route = parseGameHash(location.hash);
    await openGameRoute();
    if (state.phase === "idle") clearPlayHash();
    else if (route?.mode === "create" && movedTo === null) shell.expectCreate(route.key);
  }
}

async function onStartWalkthrough(targetGame: string): Promise<void> {
  await resumeAudio();
  cancelWatchHash();
  clearRoute();
  await startWalkthrough(targetGame);
}
shellBridge.startWalkthrough = (target) => void onStartWalkthrough(target);
let logicProjectGeneration = 0;
async function openLogicProject(projectId: ProjectId): Promise<void> {
  const generation = ++logicProjectGeneration;
  // A game that stopped on an error is still the current one, and starts anew.
  const stopped = state.phase === "error";
  if (!stopped && !(await engine.setProjectMode("create"))) return;
  if (generation !== logicProjectGeneration) return;
  if (stopped || engine.currentGame()?.projectId !== projectId) {
    const stored = lib.savedGames.value.find((game) => game.projectId === projectId);
    if (!stored) return;
    shell.expectCreate(projectId);
    await lib.onPlayLibraryGame(stored);
    if (generation !== logicProjectGeneration) return;
    shell.expectCreate(projectId);
  } else shell.setMode("create");
  const data = await loadAuthoredGame(projectId);
  if (generation !== logicProjectGeneration) return;
  const { inspectEditableProject } = await import("./project/projectWorkspaceSource.ts");
  if (generation !== logicProjectGeneration) return;
  const documents = data ? Object.keys(inspectEditableProject(data).documents) : [];
  // Create brings back the parts that were open. Only a numbered part can be gone from the game.
  const kept = (key: string) =>
    !/^(logic|picture|view|sound):/.test(key) || documents.includes(key);
  if (readSavedTabs(projectId)?.tabs?.some(kept)) return;
  const keys = documents
    .filter((key) => key.startsWith("logic:"))
    .sort((a, b) => Number(a.split(":")[1]) - Number(b.split(":")[1]));
  workspaceEditor.open(keys.includes("logic:1") ? "logic:1" : (keys[0] ?? "logic:1"));
}
shellBridge.openLogicProject = (id) => {
  void openLogicProject(id);
};

const WATCH_HASH_PREFIX = "#watch/";

/** The walkthrough the URL names, plus the tick the tape had reached. */
function watchHashTarget(): { alias: string; tick: number } | null {
  if (!location.hash.startsWith(WATCH_HASH_PREFIX)) return null;
  try {
    const [alias, tick] = decodeURIComponent(location.hash.slice(WATCH_HASH_PREFIX.length)).split(
      "/",
    );
    if (!alias) return null;
    const t = Number(tick);
    return { alias, tick: Number.isFinite(t) && t > 0 ? Math.floor(t) : 0 };
  } catch {
    return null;
  }
}

/**
 * While a walkthrough runs the URL names it, so a reload re-enters playback.
 * The runner reports progress per tape action and the watcher below forwards
 * each one; at high speed that is one history navigation apiece, which trips
 * the browser's IPC flooding protection (crbug.com/1038223). The URL tick is
 * resume precision only — pagehide stamps the exact position — so in-flight
 * writes are throttled and the trailing write reads live state.
 */
const WATCH_HASH_INTERVAL_MS = 1_000;
let watchHashLastWrite = -WATCH_HASH_INTERVAL_MS;
let watchHashTimer: number | null = null;

function writeWatchHash(alias: string, tick: number): void {
  watchHashLastWrite = performance.now();
  const target = `${WATCH_HASH_PREFIX}${encodeURIComponent(alias)}${tick > 0 ? `/${tick}` : ""}`;
  showRoute(target);
}

function cancelWatchHash(): void {
  if (watchHashTimer !== null) {
    clearTimeout(watchHashTimer);
    watchHashTimer = null;
  }
}

/** The armed write or a teardown stamp: the live tick, never a queued one. */
function flushWatchHash(): void {
  cancelWatchHash();
  if (state.walkthrough.active && state.walkthrough.alias)
    writeWatchHash(state.walkthrough.alias, state.walkthrough.tick);
}

function updateWatchHash(): void {
  const remaining = WATCH_HASH_INTERVAL_MS - (performance.now() - watchHashLastWrite);
  if (remaining <= 0) flushWatchHash();
  else if (watchHashTimer === null) watchHashTimer = window.setTimeout(flushWatchHash, remaining);
}

/** Back at the picker the URL must not name a game any more. */
function clearPlayHash(): void {
  cancelWatchHash();
  if (isGameRoute(location.hash) || location.hash.startsWith(WATCH_HASH_PREFIX)) leaveRoute();
}

const latestAgentAudio = computed(
  () => [...state.agentLog].reverse().find((entry) => entry.audio?.length)?.audio ?? [],
);
function releaseMovement(): void {
  playArea.value?.releaseMovement();
}

function onTakeControl(): void {
  // A paused walkthrough hands over a paused game: the play bar's Resume starts it.
  const paused = state.walkthrough.status === "paused";
  releaseMovement();
  void stopWalkthrough(true);
  if (paused) engine.historyView.pauseAtLive();
  nextTick(() => {
    playArea.value?.focusInput();
  });
}

function resizeViewport(): void {
  const opened = !viewport.value.keyboard;
  viewport.value = nextViewportLayout(
    viewport.value,
    window.innerWidth,
    visibleHeight(),
    // An editor on a phone fits above the keyboard; the game keeps its size.
    {
      virtualKeyboard:
        touchControls.value && (playAreaShown.value || !workspaceEditor.phoneFrame.value),
    },
  );
  // Typing on a phone: bring the whole game screen, with the command line it
  // draws, to the top of what the keyboard leaves visible.
  if (opened && viewport.value.keyboard && state.phase === "running")
    nextTick(() => playArea.value?.revealScreen());
}

/**
 * A field stores what was typed as the cursor leaves it. A hidden page may never come back on a
 * phone, so its field stores now, and the cursor stays for the creator who does come back.
 */
function commitTypedText(leaving = false): void {
  const field = document.activeElement;
  if (
    !field?.matches(
      ':is(input:not([type]), input[type="text"], input[type="number"], textarea):read-write',
    )
  )
    return;
  if (field instanceof HTMLInputElement && field.type === "number") {
    // A step only says how far the arrows go, so a number between two steps counts.
    const { badInput, rangeUnderflow, rangeOverflow } = field.validity;
    if (field.value === "" || badInput || rangeUnderflow || rangeOverflow) return;
  }
  field.dispatchEvent(new Event("change", { bubbles: true }));
  // A name stores on blur. The cursor itself stays: WebKit can crash when it leaves a closing page.
  if (leaving) field.dispatchEvent(new FocusEvent("blur"));
}

/**
 * The page is going away: ask for one last snapshot before it does. A reload
 * is the case this whole path exists for, and `visibilitychange` is the last
 * event that still reliably gets a turn of the event loop.
 */
function onPageHidden(): void {
  if (document.visibilityState === "hidden") {
    commitTypedText();
    releaseMovement();
    flushWatchHash();
    void flushAutosave();
  }
}

function onPageHide(event: PageTransitionEvent): void {
  // A page that the browser only sets aside comes back as the creator left it.
  commitTypedText(!event.persisted);
  flushWatchHash();
  void flushAutosave();
}

/**
 * Phone browsers start sound only inside a gesture, and iOS stops it when the
 * player switches apps. Every tap or key press while a game runs turns it back
 * on; typing a command is often the only gesture a phone player makes. These
 * events are the ones WebKit counts as activation (a press start is not).
 */
const AUDIO_UNLOCK_EVENTS = ["pointerup", "touchend", "keydown"] as const;
function unlockAudioFromGesture(event: Event): void {
  if (state.phase !== "running" || state.paused || state.soundMuted) return;
  if (document.querySelector("dialog[open]") !== null) return;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest("[data-audio-mute-control], dialog, [role='dialog'], [role='alertdialog']"))
    return;
  const playRoot = playArea.value?.rootEl;
  if (!playRoot) return;
  if (creating.value) {
    // In Create mode, only intentional interaction with the visible playtest
    // surface unlocks gameplay audio; typing or clicking in editors never does.
    if (!playAreaShown.value || !target || !playRoot.contains(target)) return;
  } else if (target !== null && !playRoot.contains(target)) {
    if (
      event.type !== "keydown" ||
      (target !== document.body && target !== document.documentElement)
    )
      return;
  }
  resumeAudio().catch(() => {});
}

/**
 * Vite HMR (development only; the whole block is dead code in a build).
 *
 * A dev reload is a reload like any other, but it is one we get told about in
 * advance — and Vite awaits both of these hooks, so the flush is real rather
 * than best-effort:
 *
 * - `vite:beforeFullReload` fires before `location.reload()` and its listeners
 *   are awaited (`Promise.allSettled` in the client's `notifyListeners`), so a
 *   bounded flush lands in localStorage before the page goes. Editing anything
 *   the engine imports (useEngine.ts, engine.worker.ts, src/) takes this path.
 * - `dispose` is awaited before the replacement module is imported. Editing
 *   THIS component hot-reloads it without a page reload, which re-runs setup
 *   and builds a new engine, so the freshest image is handed over in memory
 *   through `import.meta.hot.data` and the resume needs no storage round trip
 *   and no reload at all. The old instance's worker is terminated in
 *   `onUnmounted` rather than here: a template-only update disposes the module
 *   but keeps the running instance, and killing its engine would be wrong.
 * - `vite:beforeUpdate` is belt and braces for the updates that do neither.
 */
if (import.meta.hot) {
  import.meta.hot.on("vite:beforeFullReload", async () => {
    await flushAutosave(500);
  });
  import.meta.hot.on("vite:beforeUpdate", async () => {
    await flushAutosave(300);
  });
  import.meta.hot.dispose(async (data: Record<string, unknown>) => {
    await flushAutosave(500);
    data["monotio_agi_resume"] = lastAutosaveRecord();
  });
}

// Resolve a game link before Home starts previews of unrelated library cards.
const initialRoutePending = ref(parseGameHash(location.hash) !== null);
let appUnmounted = false;
async function mountApplication(): Promise<void> {
  const initialHash = location.hash;
  // A reload on the way Home stays there: the step forgets the game.
  if (!initialHash) clearRoute();
  // An unreadable game route can never resume: drop it before anything waits.
  if (isGameRoute(location.hash) && !parseGameHash(location.hash)) clearPlayHash();
  fullscreen.mount();
  window.addEventListener("blur", releaseMovement);
  window.visualViewport?.addEventListener("resize", resizeViewport);
  window.addEventListener("resize", resizeViewport);
  window.addEventListener("keydown", onGlobalKeydown);
  window.addEventListener("keyup", onGlobalKeyup);
  window.addEventListener("hashchange", onMenuHashChange);
  window.addEventListener("popstate", onPopState);
  window.addEventListener("beforeunload", pageLeaves);
  for (const type of PAGE_STAYS_EVENTS) window.addEventListener(type, pageStays, true);
  document.addEventListener("visibilitychange", onPageHidden);
  window.addEventListener("pagehide", onPageHide);
  for (const type of AUDIO_UNLOCK_EVENTS)
    window.addEventListener(type, unlockAudioFromGesture, { capture: true, passive: true });
  try {
    const indexChanged = await reconcileGameIndex();
    if (indexChanged) lib.refreshLibrary();
    else lib.refreshLibraryIfChanged();
    await lib.refreshUnsupportedProjects();
  } catch (error) {
    if (appUnmounted) return;
    lib.libraryActionError.value = `Your saved game library could not be refreshed: ${String(error).replace(/^Error: /, "")}`;
  }
  if (appUnmounted) return;
  lib.mountCatalog();
  onMenuHashChange();
  await discoverGames();
  if (appUnmounted) return;
  // Startup may finish after the player has opened a game from Home.
  if (state.phase !== "idle" || location.hash !== initialHash) return;
  // Nobody loses progress to a reload: while a game runs the URL names it
  // (`#play/<aliasOrProjectId>`), and only a reload carrying that hash boots straight back
  // into the autosave. A reload from the picker lands on the picker, which
  // keeps offering the Resume card from the pending autosave.
  // A hot module update hands the running game over in memory: no reload
  // happened, so there is nothing to read back and the resume is instant.
  const finish = import.meta.hot?.data?.["monotio_agi_resume"] as AutosaveRecord | undefined;
  if (import.meta.hot?.data) delete import.meta.hot.data["monotio_agi_resume"];
  lib.refreshPendingAutosave();
  const watchTarget = watchHashTarget();
  if (finish) await resumeFromRecord(finish, llmConfig());
  else if (watchTarget)
    // startWalkthrough drives the tape to completion: await would suspend the
    // rest of mount — including the GPU stage the walkthrough paints into.
    void startWalkthrough(watchTarget.alias, { initialTick: watchTarget.tick }).catch((e) => {
      state.phase = "error";
      state.error = e instanceof Error ? e.message : String(e);
    });
  else if (followUnsupportedProjectRoute()) {
    shell.reset();
  } else if (await followEmptyProjectRoute()) {
    return;
  } else await openGameRoute();
  if (state.phase === "idle") {
    shell.reset();
    clearPlayHash();
  }
}
onMounted(() =>
  mountApplication().finally(() => {
    initialRoutePending.value = false;
  }),
);

/** Home's note about the link it was opened with; cleared once any game runs. */
const routeNote = ref("");
const unsupportedRouteId = ref("");
const unsupportedRouteProject = computed(() =>
  lib.unsupportedProjects.value.find((game) => game.projectId === unsupportedRouteId.value),
);

/** A future project link opens its recovery actions before any playable reader runs. */
function followUnsupportedProjectRoute(): boolean {
  const key = parseGameHash(location.hash)?.key;
  const game = lib.unsupportedProjects.value.find((entry) => entry.projectId === key);
  if (!game) return false;
  unsupportedRouteId.value = game.projectId;
  return true;
}

/**
 * The catalog game a link names, by its id or by the address its library copy
 * gets (`catalog-<id>-<version>`). An older version's link names it too.
 */
function catalogGameNamed(key: string): string | undefined {
  return lib.catalogEntries.value
    .filter(
      ({ id, version }) =>
        key === id ||
        key === `catalog-${id}-${version}` ||
        (key.startsWith(`catalog-${id}-`) && /^\d/.test(key.slice(`catalog-${id}-`.length))),
    )
    .sort((a, b) => b.id.length - a.id.length)[0]?.id;
}

/** The site's own game list loads beside startup; a link to one of its games waits for it. */
async function hostedCatalogSettled(): Promise<void> {
  if (!lib.hostedCatalogBusy.value) return;
  await new Promise<void>((resolve) => {
    const stop = watch(lib.hostedCatalogBusy, (busy) => {
      if (busy) return;
      stop();
      resolve();
    });
  });
}

/** Open the game the address names, at its saved position if it has one. */
async function openGameRoute(): Promise<void> {
  const key = parseGameHash(location.hash)?.key;
  openingRoute = true;
  try {
    // Only a routed key that proves no resume offer takes the ordinary routed
    // open. An offer that was attempted and refused stays the runtime's own
    // visible result — never retried and never booted over by this caller.
    if (key && (await lib.routedResume(key)) === "absent") await openRoutedGame(key);
  } finally {
    openingRoute = false;
    if (state.phase === "idle") movedTo = null;
  }
}

/**
 * A cold `#play/<target>` or `#create/<target>` whose game has no pending
 * autosave: a link opened or pasted opens the stored library project or
 * installed edition it names (its own autosave, or a fresh boot). A reload
 * keeps landing on Home, which offers the game, as it always has. A catalog
 * game this browser does not hold yet is added and played; any other gets a
 * note.
 */
async function openRoutedGame(key: string): Promise<void> {
  const stored = lib.savedGames.value.find((game) => game.projectId === key);
  const norm = key.toLowerCase();
  const installed = (state.installedGames ?? []).some((game) =>
    [game.hash, game.alias, game.folder, game.wordsSha256].some(
      (spelling) => spelling?.toLowerCase() === norm,
    ),
  );
  if (!stored && !installed) {
    const hash = location.hash;
    let catalog = catalogGameNamed(key);
    if (catalog === undefined) {
      await hostedCatalogSettled();
      // Another address or game took over while the list loaded.
      if (appUnmounted || location.hash !== hash || state.phase !== "idle") return;
      catalog = catalogGameNamed(key);
    }
    if (catalog !== undefined) return lib.playCatalogGame(catalog);
    routeNote.value =
      "That game isn't in this browser. Ask the person who shared it for the Playable game file, then use Add game.";
    return;
  }
  const navigation = performance.getEntriesByType("navigation")[0];
  if (
    initialRoutePending.value &&
    navigation instanceof PerformanceNavigationTiming &&
    navigation.type === "reload" &&
    parseGameHash(location.hash)?.mode !== "create"
  )
    return;
  if (stored) return lib.onPlayLibraryGame(stored);
  try {
    await lib.onPlayLocalGame(key);
  } catch (error) {
    lib.libraryActionError.value = String(error).replace(/^Error: /, "");
  }
}

onUnmounted(() => {
  appUnmounted = true;
  playAgent.retire();
  fullscreen.dispose();
  lib.unmountCatalog();
  cancelWatchHash();
  releaseMovement();
  window.removeEventListener("blur", releaseMovement);
  window.visualViewport?.removeEventListener("resize", resizeViewport);
  window.removeEventListener("resize", resizeViewport);
  presentation.dispose();
  window.removeEventListener("keydown", onGlobalKeydown);
  window.removeEventListener("keyup", onGlobalKeyup);
  window.removeEventListener("hashchange", onMenuHashChange);
  window.removeEventListener("popstate", onPopState);
  window.removeEventListener("beforeunload", pageLeaves);
  for (const type of PAGE_STAYS_EVENTS) window.removeEventListener(type, pageStays, true);
  document.removeEventListener("visibilitychange", onPageHidden);
  window.removeEventListener("pagehide", onPageHide);
  for (const type of AUDIO_UNLOCK_EVENTS)
    window.removeEventListener(type, unlockAudioFromGesture, { capture: true });
  releaseAgentAudioPreviews();
  // Development only: this instance is being replaced by a hot update, and its
  // worker would otherwise keep ticking (and autosaving) behind the new one.
  if (import.meta.hot) shutdownEngine();
});
// The URL is the source of truth for "a game is running": name it, and its
// mode, while the game runs. A remix can turn the running game into a new
// game without leaving the running phase, so the unpause after a remix turn
// re-asserts the hash from whatever is booted then. Back at the picker (the
// player ejected, or a boot failed) the hash is cleared, the next game opens
// in Play, and the autosave slot is re-read so the offer below matches storage.
watch(
  () =>
    [
      state.phase,
      state.paused,
      state.walkthrough.active,
      state.walkthrough.tick,
      state.patchTick,
    ] as const,
  ([phase, paused, watching]) => {
    if (phase === "running") {
      routeNote.value = "";
      if (movedTo !== null) followInGame(movedTo);
      movedTo = null;
      if (!paused || (!watching && !state.historyView.active)) {
        if (watching) updateWatchHash();
        else shell.markRoute();
      }
      return;
    }
    if (phase === "idle" || phase === "error") {
      movedTo = null;
      shell.reset();
      clearPlayHash();
      lib.syncMenuPhase();
    }
  },
);
</script>

<template>
  <div
    ref="appRootEl"
    class="app-container"
    :class="{
      'at-menu': state.phase === 'idle' || state.phase === 'error',
      'in-game': state.phase === 'running',
      'is-fullscreen': shellBridge.fullscreen.value && state.phase === 'running' && !creating,
      'touch-layout': touchControls,
      'layout-portrait': viewport.height >= viewport.width,
      'layout-landscape-short': viewport.width > viewport.height && viewport.height <= 600,
      'original-aspect': originalAspect,
      'workspace-focus': creating && workspaceEditor.focus.value,
    }"
    :style="{
      '--layout-height': `${viewport.height}px`,
      ...gameAspectStyle(displayAspect(state.profile, state.amigaRegion, originalAspect)),
    }"
  >
    <div class="shell">
      <CreateKeyboard
        v-if="creating"
        ref="createKeyboard"
        :registry="commands"
        @focus-game="playArea?.focusInput()"
        @zone-change="releaseMovement"
      />
      <GameHeader
        :touch-controls="touchControls"
        :crt-amount="crtAmount"
        :original-aspect="originalAspect"
        :gpu-backend="gpuBackend"
        :debug-open="debugOpen"
        :export-busy="exportBusy"
        :export-refusal="exportRefusal"
        @update:touch-controls="touchControls = $event"
        @update:crt-amount="crtAmount = $event"
        @update:original-aspect="originalAspect = $event"
        @update:debug-open="debugOpen = $event"
        @trigger-key="(code) => playArea?.triggerKey(code)"
        @export-zip="exportWorkspaceGame"
        @start-walkthrough="onStartWalkthrough"
        @developer-activity="openDeveloperActivity"
      >
        <WalkthroughBar
          v-if="state.walkthrough.active"
          :walkthrough="state.walkthrough"
          @take-control="onTakeControl"
        />
        <p
          v-if="!state.walkthrough.active && state.walkthrough.error"
          class="export-refusal"
          data-testid="walkthrough-error"
          role="alert"
        >
          {{ state.walkthrough.error }}
        </p>
      </GameHeader>

      <!-- One grid for both modes, so the live stage (and its GPU canvas) is
           never remounted: Create adds docks around it, Play's Agent drawer
           takes the right column. -->
      <div
        class="shell-body"
        :role="state.phase === 'running' ? 'main' : undefined"
        :style="
          creating
            ? {
                '--workspace-game': `minmax(var(--workspace-game-min), ${workspaceEditor.effectiveSplit.value}fr)`,
                '--workspace-edit': `minmax(var(--workspace-edit-min), ${100 - workspaceEditor.effectiveSplit.value}fr)`,
              }
            : undefined
        "
        :class="{
          'shell-body--create': creating,
          'shell-body--workspace': creating,
          'shell-body--no-editor': creating && !workspaceEditor.selected.value,
          'shell-body--logic': creating && workspaceEditor.kind.value === 'logic',
          'shell-body--sound': creating && workspaceEditor.kind.value === 'sound',
          'shell-body--stacked': creating && workspaceEditor.stackedLayout.value,
          'shell-body--beside': creating && workspaceEditor.besideGame.value,
          'shell-body--focus':
            creating && workspaceEditor.focus.value && !!workspaceEditor.selected.value,
          'shell-body--sheet': creating && phone,
          'shell-body--fold-left': creating && !phone && workspace.collapsed.left,
          'shell-body--fold-right': creating && !phone && workspace.collapsed.right,
          'shell-body--asking': !creating && state.phase === 'running' && state.powerUp.open,
          'agent-open': state.phase === 'running' && state.powerUp.open,
        }"
      >
        <CreateWorkspace
          v-if="
            state.phase === 'running' && (creating || workspaceEditor.retained.value.length > 0)
          "
          :creating="creating"
        />
        <PlayArea
          v-if="state.phase === 'running'"
          v-show="playAreaShown"
          ref="playArea"
          :touch-controls="touchControls"
          :crt-amount="crtShown"
          :original-aspect="originalAspect"
          :inspector-docked="creating"
        >
          <template #room-generation>
            <RoomGenerationOverlay v-if="state.roomGeneration" />
          </template>
          <template #stage-actions>
            <UiChip
              v-if="creating"
              :tone="workspaceEditor.pendingAdmission.value ? 'warn' : 'ok'"
              dot
              data-testid="workspace-live"
              :title="
                workspaceEditor.pendingAdmission.value ? undefined : 'Timeline: present moment'
              "
              :aria-label="
                workspaceEditor.pendingAdmission.value ? undefined : 'Timeline: present moment'
              "
              >{{
                workspaceEditor.pendingAdmission.value ? VOCABULARY.waitingUpdate.label : "Now"
              }}</UiChip
            >
            <ProjectRestartNotice v-if="creating && engine.pendingProjectRestart.value" />
          </template>
          <template #screen-notes>
            <StartOverNote />
            <!-- While Exit asks about unsaved work, its question stands in for these. -->
            <template v-if="!workspaceEditor.exitRefusal.value">
              <UiToast
                v-if="state.checkpointProblem && !creating"
                tone="warn"
                data-testid="checkpoint-notice"
              >
                {{ state.checkpointProblem }}
              </UiToast>
              <UiToast v-if="state.entryProblem" tone="warn" data-testid="entry-notice">
                {{ state.entryProblem }}
              </UiToast>
            </template>
            <OtherTabNotice v-if="state.otherTab && playAreaShown" />
            <UiToast
              v-if="state.returnNote !== null && !creating"
              :key="state.returnNote"
              dismissible
              timed
              data-testid="return-note"
              @dismiss="state.returnNote = null"
            >
              {{ numberedLabel("room", state.returnNote, labels) }} started fresh with your changes.
            </UiToast>
            <UiToast
              v-if="lib.freshStartNotice.value"
              :key="lib.freshStartNotice.value.id"
              dismissible
              timed
              data-testid="fresh-start-notice"
              @dismiss="lib.dismissFreshStartNotice()"
            >
              {{ lib.freshStartNotice.value.message }}
            </UiToast>
            <UiToast
              v-if="state.returnProblem && state.returnRoom === null"
              tone="warn"
              data-testid="return-notice"
            >
              <span>{{ state.returnProblem }}</span>
              <UiButton size="sm" @click="restartPlay">Restart</UiButton>
            </UiToast>
            <UiToast v-if="repeating" tone="warn" data-testid="repeating-notice">
              <template v-if="creating">
                <span
                  >{{ repeating.name }} seems to repeat forever. Change it, then update the
                  game.</span
                >
                <UiButton
                  v-if="!repeatingOpen"
                  size="sm"
                  @click="workspaceEditor.open(repeating.key)"
                  >Open {{ repeating.name }}</UiButton
                >
              </template>
              <template v-else>
                <span
                  >The game seems stuck in {{ repeating.name }}. Restart it if it does not go
                  on.</span
                >
                <UiButton size="sm" @click="restartRepeatingGame">Restart</UiButton>
              </template>
            </UiToast>
          </template>
          <template #strip-actions>
            <UiButton
              v-if="state.phase === 'running' && !creating"
              icon="sparkles"
              size="sm"
              class="agent-button"
              :class="{ 'agent-button--away': state.powerUp.open }"
              data-testid="menu-agent"
              :aria-label="ai.changeWaits.value ? 'Agent, a change waits for you' : 'Agent'"
              :data-waits="ai.changeWaits.value"
              :aria-expanded="state.powerUp.open"
              title="Ask questions or get hints about this game."
              :disabled="
                (state.powerUp.mode === 'room' && state.powerUp.open) ||
                state.recording.active ||
                state.historyView.active
              "
              @click="shell.toggleAsk()"
            >
              {{ VOCABULARY.agent.label }}
            </UiButton>
          </template>
        </PlayArea>
        <!-- An editor may cover the stage that shows this card. -->
        <RoomGenerationOverlay v-if="engine.roomMap?.buildWaits.value && !playAreaShown" />
        <AgentDrawer v-if="state.phase === 'running' || emptyProject !== null" />
      </div>
    </div>

    <AiSettingsDialog
      v-if="ai.dialogRequested.value"
      ref="aiSettingsDialog"
      :settings="aiSettings"
      :budget-usd="taskBudget"
      :models="MODEL_OPTIONS"
      :allow-stub="testMode"
      :saving="aiSettingsSaving"
      :error="aiSettingsError"
      :note="aiSettingsNote"
      :task-running="ai.aiTaskRunning.value"
      @save="applyAiSettings"
      @remove-key="removeAiKey"
      @closed="onAiSettingsClosed"
    />

    <main v-show="state.phase !== 'running'" class="home">
      <SetupPanel
        :route-note="routeNote"
        :route-pending="initialRoutePending"
        :unsupported-project="unsupportedRouteProject"
      />
    </main>

    <!-- Below the fold: while Focus holds the page still they wait hidden,
         out of Tab's reach. -->
    <SoundPreview
      v-if="!state.powerUp.open && latestAgentAudio.length"
      :audio="latestAgentAudio"
      data-testid="latest-sound-preview"
    />

    <UiDialog
      v-model:open="activitySheetOpen"
      title="Developer activity"
      size="lg"
      data-testid="developer-activity-sheet"
    >
      <AgentLogPanel v-if="activitySheetOpen" @booted="activitySheetOpen = false" />
    </UiDialog>

    <ReferenceUpload v-if="referenceUpload.open" />

    <WorldMap v-if="mapOpen" />
  </div>
</template>
