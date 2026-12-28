<script setup lang="ts">
import StaleTabNote from "../play/StaleTabNote.vue";
/**
 * The top chrome. At the menu screen: the brand, Help, GitHub and Settings.
 * While a game runs: the PlayBar, then the notices that belong above the
 * stage (export, eject and Start over refusals, history retries, the test-recording bar,
 * the walkthrough bar passed in the default slot). It also owns the dialogs
 * those controls open: the settings sheet, the Help guide, Game controls and
 * the recorded-test save dialog. The engine API is injected, never passed.
 */
import ProjectJournalRecovery from "../home/ProjectJournalRecovery.vue";
import HelpGuide from "./HelpGuide.vue";
import BrandMark from "../ui/BrandMark.vue";
import { useWorkspaceEditor } from "./workspaceEditor.ts";
import PlayBar from "./PlayBar.vue";
import SettingsSheet from "./SettingsSheet.vue";
import UiBanner from "../ui/UiBanner.vue";
import UiButton from "../ui/UiButton.vue";
import UiDialog from "../ui/UiDialog.vue";
import UiInput from "../ui/UiInput.vue";
import UiToast from "../ui/UiToast.vue";
import { useProjectLabels } from "./useProjectLabels.ts";
import type { HelpActionKind, HelpRequest } from "./helpContent.ts";
import { computed, onWatcherCleanup, ref, shallowRef, useId, useTemplateRef, watch } from "vue";
import { useEngineApi } from "../engine/engineContext.ts";
import { useAiSettings } from "../settings/useAiSettings.ts";
import { useShellBridge } from "./shellBridge.ts";
import { useShell } from "./useShell.ts";
import { useStudioLauncher } from "./useStudioLauncher.ts";
import type { DownloadKind } from "../library/downloadName.ts";
import { useGameLibrary } from "../library/useGameLibrary.ts";
import { NEVER_SAVED_MESSAGE } from "../project/projectTransaction.ts";
import { getCachedGameMeta } from "../project/gameStorage.ts";
import { lessonCatalogId, lessonSetFor } from "../lessons/registry.ts";
import type { LessonSet, StudioLesson } from "../lessons/types.ts";
import { projectId } from "../../../src/gameIdentity.ts";
import { gameShortcuts } from "../play/gameControls.ts";
import { modalWaitsOnClock } from "../engine/useEngineTypes.ts";
import { HistoryUnsavedError } from "../engine/useGameLifecycle.ts";
import {
  suggestAssertions,
  type AssertionSuggestion,
  type RecordingSnapshot,
} from "../authoring/gameRecording.ts";

const {
  touchControls,
  crtAmount,
  originalAspect,
  gpuBackend,
  debugOpen,
  exportBusy,
  exportRefusal,
} = defineProps<{
  touchControls: boolean;
  crtAmount: number;
  originalAspect: boolean;
  gpuBackend: string | undefined;
  debugOpen: boolean;
  exportBusy: boolean;
  exportRefusal: string;
}>();

const emit = defineEmits<{
  "update:touchControls": [value: boolean];
  "update:crtAmount": [value: number];
  "update:originalAspect": [value: boolean];
  "update:debugOpen": [value: boolean];
  "trigger-key": [code: number];
  "export-zip": [kind: DownloadKind];
  "start-walkthrough": [target: string];
  "developer-activity": [];
}>();

const engine = useEngineApi();
const {
  state,
  resumeAudio,
  ejectGame,
  startTestRecording,
  stopTestRecording,
  cancelTestRecording,
  saveRecordedTest,
  retryHistorySave,
  startNewTimeline,
  readOldTimeline,
  currentGame,
} = engine;
const { openAiSettings } = useAiSettings();
const bridge = useShellBridge();
const shell = useShell();
const workspaceEditor = useWorkspaceEditor();
const { onStartOver: startGameOver } = useGameLibrary();

watch(
  () => [state.phase, state.patchTick, state.copyCreated] as const,
  () => {
    if (!state.copyCreated) return;
    if (state.phase !== "running" || currentGame()?.projectId !== state.copyCreated.projectId) {
      state.copyCreated = null;
      return;
    }
    function dismissOnEscape(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      state.copyCreated = null;
    }
    window.addEventListener("keydown", dismissOnEscape, true);
    onWatcherCleanup(() => window.removeEventListener("keydown", dismissOnEscape, true));
  },
);

const controlsOpen = ref(false);
const helpGuide = useTemplateRef("helpGuide");
const settingsSheet = useTemplateRef("settingsSheet");
const settingsOpen = computed(() => settingsSheet.value?.open ?? false);

function toggleSettings(trigger: HTMLElement): void {
  settingsSheet.value?.toggle(trigger);
}
bridge.openSettings = toggleSettings;

/** The Help guide's "Show me" actions this screen can perform right now. */
const studios = useStudioLauncher();
const helpActions = computed<HelpActionKind[]>(() => {
  if (state.phase !== "running") return ["ai-settings", "create", "add-game"];
  const actions: HelpActionKind[] = ["controls", "map"];
  if (!state.powerUp.busy && !state.historyView.active) actions.push("hint");
  if (!state.powerUp.busy && shell.createAvailable.value) actions.push("remix");
  actions.push("ai-settings");
  if (studios.available.value) actions.push("lessons");
  return actions;
});

/**
 * The running game's Studio lessons: its catalog release's, or the one its
 * remix started from. The set loads with the guide open; a set for another
 * release never shows meanwhile.
 */
const helpLessons = shallowRef<LessonSet | undefined>();
let helpLessonsAsked = 0;
function openHelp(
  section = shell.mode.value === "create" ? "creating" : "playing",
  topic?: string,
): void {
  const game = state.phase === "running" ? currentGame() : null;
  const release =
    game && !game.installed
      ? lessonCatalogId(game.projectId, (id) => {
          const project = projectId(id);
          return project === null ? null : getCachedGameMeta(project);
        })
      : undefined;
  const shown = helpLessons.value;
  if (shown && (shown.catalogId !== release?.id || shown.version !== release.version))
    helpLessons.value = undefined;
  const asked = ++helpLessonsAsked;
  void lessonSetFor(release)
    .catch(() => undefined)
    .then((set) => {
      if (asked === helpLessonsAsked) helpLessons.value = set;
    });
  helpGuide.value?.open(section, topic);
}
bridge.openHelp = openHelp;

function onHelpLesson(lesson: StudioLesson): void {
  void studios.open(lesson.open, lesson);
}

function onHelpAction(request: HelpRequest): void {
  switch (request.kind) {
    case "controls":
      controlsOpen.value = true;
      return;
    case "map":
      if (shell.mode.value === "create") workspaceEditor.open("map");
      else engine.roomMap?.openMap();
      return;
    case "hint":
      bridge.openAsk();
      return;
    case "remix":
      shell.openRemix();
      return;
    case "ai-settings":
      openAiSettings(null, "header");
      return;
    case "create":
      void bridge.openCreateSection();
      return;
    case "add-game": {
      const addGame = document.getElementById("open-game");
      addGame?.scrollIntoView({ block: "center" });
      addGame?.querySelector<HTMLElement>("[data-testid='open-game-menu']")?.focus();
      return;
    }
  }
}

function closeNavMenus(): void {
  controlsOpen.value = false;
  settingsSheet.value?.close("stay");
}
bridge.closeNavMenus = closeNavMenus;

/**
 * Game controls closes back into the game: its keyboard, not the Help menu
 * item that opened it. The close event can arrive while focus still sits on
 * the closing dialog's button, which then drops to the body; focus the player
 * already moved elsewhere stays where it is.
 */
function onControlsClosed(): void {
  const active = document.activeElement;
  const dropped =
    active === null || active === document.body || active.closest("dialog:not([open])") !== null;
  if (state.phase === "running" && dropped) bridge.focusGameInput();
}

const shortcuts = computed(() => gameShortcuts(state.controls));
const shortcutsBlocked = computed(
  () =>
    state.paused ||
    (state.modal !== null && !modalWaitsOnClock(state.modal)) ||
    state.prompt !== null ||
    state.textMode,
);

function triggerKey(code: number): void {
  closeNavMenus();
  emit("trigger-key", code);
}

function onStartWalkthrough(targetGame: string): void {
  emit("start-walkthrough", targetGame);
}

/** Live exports only; the shell owns the export path and the refusal banner. */
function onExportAgiZip(kind: DownloadKind): void {
  emit("export-zip", kind);
}

const ejectBusy = ref(false);
/** Why a room that AI makes keeps the player in the game (unsavedRoom). */
const ROOM_STAYS = {
  building: "The Agent is still working. Try again when it finishes.",
  waiting: "The next room is waiting for you. Finish or discard it, then leave.",
};
const roomStays = ref("");
const roomStaysNote = useTemplateRef("roomStaysNote");
// On the top layer, so it also shows over an open window when the browser's Back leaves the game.
watch(roomStays, () => (roomStaysNote.value?.$el as HTMLElement | undefined)?.togglePopover(true), {
  flush: "post",
});
function roomKeepsGame(): boolean {
  const room = engine.unsavedRoom();
  roomStays.value = room ? ROOM_STAYS[room] : "";
  return room !== null;
}
async function onEjectGame(
  leave: "save" | "abandonUnsaved" | "abandonHistory" = "save",
  retry = false,
): Promise<void> {
  if (ejectBusy.value || roomKeepsGame()) return;
  ejectBusy.value = true;
  if (!retry) ejectRefusal.value = "";
  historyExit.value = false;
  try {
    // A field stores what was typed as it loses focus, which the browser's Back does not cause.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    if (retry) await workspaceEditor.retry.value?.();
    if (leave === "abandonUnsaved") await engine.discardProject();
    else await engine.flushProject();
    // An edit that cannot be saved keeps the game open, and then its dialogs stay too.
    closeNavMenus();
    for (const dialog of document.querySelectorAll("dialog")) dialog.close();
    await ejectGame(
      leave === "abandonUnsaved"
        ? { abandonUnsaved: true, abandonProject: true, abandonHistory: true }
        : leave === "abandonHistory"
          ? { abandonHistory: true }
          : undefined,
    );
  } catch (error) {
    // Only the timeline is still owed: its own question, not a refusal.
    historyExit.value = error instanceof HistoryUnsavedError;
    ejectRefusal.value = historyExit.value ? "" : String(error).replace(/^Error: /, "");
  } finally {
    ejectBusy.value = false;
  }
}
bridge.leaveGame = () => void onEjectGame();
bridge.roomKeepsGame = roomKeepsGame;
/**
 * Exit's question about work that is not saved. While it stands it is the one message about that
 * work: a notice whose ways out it holds steps back, and returns with Cancel.
 */
const ejectRefusal = ref<string>("");
/** Only this page has the game, so leaving loses all of it. */
const neverSaved = computed(() => state.projectRemoved === NEVER_SAVED_MESSAGE);
const projectSaveRefused = computed(
  () =>
    shell.mode.value === "play" && engine.projectSave.value.state === "failed" && !state.otherTab,
);
async function retryPlaySave(): Promise<void> {
  await engine.flushProject().catch(() => {});
  if (state.historyUnsaved) await retryHistorySave();
}
watch(ejectRefusal, (message) => {
  workspaceEditor.exitRefusal.value = message.length > 0;
});
/** Exit waits on this session's timeline: leave without it, or stay. */
const historyExit = ref(false);

/**
 * The game's own Start over. Like Exit it waits on this session's timeline;
 * when that is not saved, the game plays on as it was and the notice offers
 * Try again, Start over anyway (without the unsaved timeline) or Stay.
 */
async function onStartOver(anyway = false): Promise<void> {
  historyStartOver.value = false;
  if (roomKeepsGame()) return;
  if (!touchControls) bridge.focusGameInput();
  try {
    await startGameOver(anyway ? { abandonHistory: true } : undefined);
  } catch (error) {
    if (!(error instanceof HistoryUnsavedError)) throw error;
    historyStartOver.value = true;
  }
}
const historyStartOver = ref(false);
watch(
  () => state.phase,
  (phase) => {
    if (phase !== "running") {
      historyStartOver.value = false;
      ejectRefusal.value = "";
      roomStays.value = "";
    }
  },
);

/**
 * The timeline notices. A tape this version cannot extend offers a new
 * timeline (confirmed first; the old one is kept as it is) and the old
 * one's download. Try now's "Saved." clears itself after a moment.
 */
const confirmNewTimeline = ref(false);
async function onStartNewTimeline(): Promise<void> {
  confirmNewTimeline.value = false;
  await startNewTimeline();
}
async function onDownloadOldTimeline(): Promise<void> {
  const json = await readOldTimeline();
  if (json === null) return;
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${currentGame()?.projectId ?? "game"}-old-timeline.json`;
  link.click();
  URL.revokeObjectURL(url);
}
watch(
  () => state.historyRetry?.status,
  (status) => {
    if (status === "saved")
      setTimeout(() => {
        if (state.historyRetry?.status === "saved") state.historyRetry = null;
      }, 4000);
  },
);

/** Game-test recording: the worker captures; this dialog names and saves. */
const recordOpen = ref(false);
const recordFormId = useId();
const recordNameField = useTemplateRef("recordNameField");
const recordSnapshot = ref<RecordingSnapshot>();
const labels = useProjectLabels();
const recordSuggestions = ref<AssertionSuggestion[]>([]);
const recordName = ref("");
const recordError = ref("");
const recordResult = ref("");
const recordSaving = ref(false);
let recordSavedTests: string | Uint8Array | undefined;
// A later test edit ends the earlier confirmation, including draft room cleanup.
watch(
  () => {
    void state.phase;
    void state.patchTick;
    return engine.getProjectSession();
  },
  (session) => {
    recordResult.value = "";
    if (!session) return;
    const changed = () => {
      if (session.workingSnapshot().read("tests")?.content !== recordSavedTests)
        recordResult.value = "";
    };
    const off = session.subscribe(changed);
    const offDrafts = session.subscribeDrafts(changed);
    onWatcherCleanup(() => {
      off();
      offDrafts();
    });
  },
  { immediate: true },
);

async function onRecordStart(): Promise<void> {
  recordResult.value = "";
  resumeAudio();
  await startTestRecording();
}
bridge.startPlaytest = () => void onRecordStart();

async function onRecordStop(): Promise<void> {
  const snapshot = await stopTestRecording();
  if (!snapshot) return;
  if ("endedBy" in snapshot) {
    state.recording.error = "";
    recordResult.value =
      "Recording ended because the game run changed. Start Playtest to record the current run.";
    return;
  }
  if (snapshot.tainted) {
    recordResult.value = "";
    state.recording.error = `Recording discarded. ${snapshot.tainted}`;
    return;
  }
  recordSnapshot.value = snapshot;
  recordSuggestions.value = suggestAssertions(
    snapshot.start.state,
    snapshot.endState,
    snapshot.printed,
    labels.value,
  );
  recordName.value = "";
  recordError.value = "";
  recordOpen.value = true;
}

async function onRecordSave(): Promise<void> {
  const snapshot = recordSnapshot.value;
  const name = recordName.value.trim();
  if (!snapshot) return;
  if (!name) {
    recordError.value = "Name the test before saving it.";
    recordNameField.value?.focus();
    return;
  }
  recordSaving.value = true;
  recordError.value = "";
  try {
    const result = await saveRecordedTest(
      snapshot,
      name,
      recordSuggestions.value.filter((suggestion) => suggestion.selected),
    );
    if (!result.ok) {
      recordError.value = result.message;
      return;
    }
    recordOpen.value = false;
    recordSavedTests = engine.getProjectSession()?.workingSnapshot().read("tests")?.content;
    recordResult.value = result.message;
  } finally {
    recordSaving.value = false;
  }
}
</script>
<template>
  <header v-if="state.phase !== 'running'" class="header">
    <a
      v-if="state.phase === 'idle' || state.phase === 'error'"
      class="publisher"
      href="https://monotio.com"
      >MONOTIO <span>/ AGI</span><BrandMark
    /></a>
    <span v-else class="publisher">MONOTIO <span>/ AGI</span><BrandMark /></span>
    <nav
      v-if="state.phase === 'idle' || state.phase === 'error'"
      class="game-nav"
      aria-label="App options"
    >
      <UiButton
        variant="ghost"
        size="sm"
        icon="help"
        aria-label="Help"
        data-testid="btn-help"
        @click="openHelp()"
      >
        Help
      </UiButton>
      <a
        class="repo-link"
        href="https://github.com/monotio/agi"
        target="_blank"
        rel="noopener"
        aria-label="Source on GitHub"
        data-testid="github-link"
      >
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path
            fill="currentColor"
            d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z"
          />
        </svg>
        <span>GitHub</span>
      </a>
      <UiButton
        variant="ghost"
        size="sm"
        icon="settings"
        aria-label="Settings"
        data-testid="settings-menu"
        aria-haspopup="dialog"
        :aria-expanded="settingsOpen"
        @click="toggleSettings($event.currentTarget as HTMLElement)"
      >
        Settings
      </UiButton>
    </nav>
  </header>
  <PlayBar
    v-else
    :settings-open="settingsOpen"
    @exit="onEjectGame()"
    @settings="toggleSettings"
    @help-guide="openHelp()"
    @keyboard-shortcuts="openHelp('shortcuts')"
    @controls="controlsOpen = true"
    @trigger-key="triggerKey"
    @start-walkthrough="onStartWalkthrough"
  />
  <UiToast
    v-if="roomStays"
    ref="roomStaysNote"
    popover="manual"
    dismissible
    timed
    class="room-stays"
    data-testid="room-stays"
    @dismiss="roomStays = ''"
    >{{ roomStays }}</UiToast
  >
  <!-- Short notes stand over the workspace and take no room from it. -->
  <div v-if="state.copyCreated || recordResult" class="short-notes-anchor">
    <div class="short-notes">
      <UiToast
        v-if="state.copyCreated"
        dismissible
        timed
        class="short-note"
        data-testid="copy-created-note"
        @dismiss="state.copyCreated = null"
      >
        Saved as your own copy of {{ state.copyCreated.originalTitle }}. The original stays
        unchanged.
      </UiToast>
      <UiToast
        v-if="recordResult"
        :key="recordResult"
        dismissible
        timed
        class="short-note"
        data-testid="record-result"
        @dismiss="recordResult = ''"
        >{{ recordResult }}</UiToast
      >
    </div>
  </div>
  <div class="shell-notices" :class="{ 'shell-notices--asking': state.powerUp.open }">
    <StaleTabNote />
    <div
      v-if="
        state.phase === 'running' &&
        !projectSaveRefused &&
        !workspaceEditor.readOnly.value &&
        workspaceEditor.save.value === 'Could not save. Retry'
      "
      class="notice-actions"
    >
      <UiButton
        size="sm"
        data-testid="download-unsaved-edits"
        :disabled="state.leaving || ejectBusy"
        @click="workspaceEditor.downloadUnsavedEdits"
      >
        Download unsaved edits
      </UiButton>
    </div>
    <ProjectJournalRecovery
      v-if="state.phase === 'running'"
      :project-id="currentGame()?.projectId"
    />
    <div v-if="exportRefusal" class="export-refusal" data-testid="export-refusal" role="alert">
      <p>{{ exportRefusal }}</p>
    </div>
    <div v-if="ejectRefusal" class="export-refusal" data-testid="eject-refusal" role="alert">
      <template v-if="neverSaved">
        <p>Browser storage could not save latest progress. Download this new game to keep it.</p>
        <p>Discard and exit removes the game.</p>
      </template>
      <template v-else>
        <p>{{ ejectRefusal }}</p>
        <p>Discard and exit removes pending edits and unsaved play progress.</p>
      </template>
      <div class="notice-actions">
        <!-- A game that was never saved has no place to save to, so Retry cannot help it. -->
        <UiButton
          v-if="!neverSaved"
          variant="primary"
          size="sm"
          data-testid="eject-retry"
          :disabled="state.leaving || ejectBusy"
          @click="onEjectGame('save', true)"
        >
          {{ ejectBusy ? "Saving…" : "Retry" }}
        </UiButton>
        <UiButton
          :variant="neverSaved ? 'primary' : 'secondary'"
          size="sm"
          data-testid="eject-download-project"
          :disabled="exportBusy"
          @click="onExportAgiZip('project')"
        >
          Download game
        </UiButton>
        <UiButton
          size="sm"
          data-testid="eject-leave-anyway"
          :disabled="state.leaving || ejectBusy"
          @click="onEjectGame('abandonUnsaved')"
        >
          Discard and exit
        </UiButton>
        <UiButton
          size="sm"
          data-testid="eject-dismiss"
          :disabled="state.leaving || ejectBusy"
          @click="ejectRefusal = ''"
        >
          Cancel
        </UiButton>
      </div>
    </div>
    <div v-if="historyExit" class="export-refusal" data-testid="eject-history" role="alert">
      <p>This session's rewind timeline is not saved yet.</p>
      <div class="notice-actions">
        <UiButton
          size="sm"
          data-testid="eject-leave-without-timeline"
          :disabled="state.leaving || ejectBusy"
          @click="onEjectGame('abandonHistory')"
        >
          Leave anyway
        </UiButton>
        <UiButton variant="primary" size="sm" data-testid="eject-stay" @click="historyExit = false">
          Cancel
        </UiButton>
        <UiButton
          variant="ghost"
          size="sm"
          data-testid="eject-keep-backup"
          :disabled="exportBusy"
          @click="onExportAgiZip('project')"
        >
          Download a backup
        </UiButton>
      </div>
    </div>
    <div
      v-if="historyStartOver"
      class="export-refusal"
      data-testid="start-over-history"
      role="alert"
    >
      <p>
        This session's rewind timeline is not saved yet, so Start over stopped. Your game is as you
        left it.
      </p>
      <div class="notice-actions">
        <UiButton size="sm" data-testid="start-over-retry" @click="onStartOver()"> Retry </UiButton>
        <UiButton size="sm" data-testid="start-over-anyway" @click="onStartOver(true)">
          Start over anyway
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          data-testid="start-over-stay"
          @click="historyStartOver = false"
        >
          Cancel
        </UiButton>
      </div>
    </div>
    <div
      v-if="state.historyBlocked"
      class="history-unsaved"
      data-testid="history-blocked"
      role="status"
    >
      <p>{{ state.historyBlocked.message }}</p>
      <template v-if="confirmNewTimeline">
        <p>The old timeline stays in this browser exactly as it is.</p>
        <UiButton size="sm" data-testid="history-new-timeline-confirm" @click="onStartNewTimeline">
          Start the new timeline
        </UiButton>
        <UiButton size="sm" variant="ghost" @click="confirmNewTimeline = false">Cancel</UiButton>
      </template>
      <template v-else>
        <UiButton size="sm" data-testid="history-new-timeline" @click="confirmNewTimeline = true">
          Start a new timeline
        </UiButton>
        <UiButton size="sm" variant="ghost" @click="onDownloadOldTimeline">
          Download the old timeline
        </UiButton>
      </template>
    </div>
    <div
      v-if="
        (projectSaveRefused ||
          (!state.historyBlocked && (state.historyUnsaved || state.historyRetry))) &&
        !ejectRefusal &&
        !historyStartOver
      "
      class="history-unsaved"
      data-testid="history-unsaved"
      role="status"
    >
      <p v-if="projectSaveRefused">Could not save.</p>
      <p v-else-if="state.historyRetry?.status === 'saving'">Saving…</p>
      <p v-else-if="state.historyRetry?.status === 'saved'">Saved.</p>
      <p v-else-if="state.historyRetry?.status === 'failed'">
        Not saved yet: {{ state.historyRetry.reason }}. Saving keeps retrying in the background.
      </p>
      <p v-else>Play keeps recording; saving is retrying in the background.</p>
      <UiButton
        v-if="projectSaveRefused || state.historyUnsaved"
        size="sm"
        data-testid="history-retry"
        :disabled="!projectSaveRefused && state.historyRetry?.status === 'saving'"
        :title="
          !projectSaveRefused && state.historyUnsaved
            ? `Not saved since ${new Date(state.historyUnsaved.since).toLocaleTimeString()}`
            : undefined
        "
        @click="projectSaveRefused ? retryPlaySave() : retryHistorySave()"
      >
        Retry
      </UiButton>
      <UiButton
        v-if="projectSaveRefused"
        size="sm"
        :disabled="exportBusy"
        @click="onExportAgiZip('project')"
      >
        Download game
      </UiButton>
    </div>
    <div
      v-if="state.recording.active"
      class="recording-bar"
      data-testid="recording-bar"
      role="status"
    >
      <span class="recording-dot" aria-hidden="true"></span>
      <span>Recording game test</span>
      <UiButton variant="primary" size="sm" data-testid="record-stop" @click="onRecordStop">
        Stop and name
      </UiButton>
      <UiButton size="sm" data-testid="record-cancel" @click="cancelTestRecording">
        Cancel
      </UiButton>
    </div>
    <slot />
    <p v-if="state.recording.error" class="export-refusal" data-testid="record-error" role="alert">
      {{ state.recording.error }}
    </p>
  </div>
  <SettingsSheet
    ref="settingsSheet"
    :touch-controls="touchControls"
    :crt-amount="crtAmount"
    :original-aspect="originalAspect"
    :gpu-backend="gpuBackend"
    :debug-open="debugOpen"
    :export-busy="exportBusy"
    @update:touch-controls="emit('update:touchControls', $event)"
    @update:crt-amount="emit('update:crtAmount', $event)"
    @update:original-aspect="emit('update:originalAspect', $event)"
    @update:debug-open="emit('update:debugOpen', $event)"
    @export-zip="onExportAgiZip"
    @start-over="onStartOver()"
    @developer-activity="emit('developer-activity')"
  />
  <HelpGuide
    ref="helpGuide"
    :available="helpActions"
    :lessons="helpLessons"
    @action="onHelpAction"
    @lesson="onHelpLesson"
  />
  <UiDialog
    v-model:open="controlsOpen"
    title="Game controls"
    size="sm"
    close-testid="controls-close"
    :restore-focus="false"
    data-testid="game-controls"
    @closed="onControlsClosed"
  >
    <p class="controls-hint">
      Arrow keys move. Type a command and press Enter. Escape opens the game's own menu.
    </p>
    <p v-if="!shortcuts.length" class="controls-hint">
      Shortcuts appear here when the game registers them.
    </p>
    <template v-else>
      <p class="controls-hint">Some shortcuts work only in certain rooms.</p>
      <p v-if="shortcutsBlocked" class="controls-hint">Return to the game to use shortcuts.</p>
      <div class="shortcut-list">
        <button
          v-for="shortcut in shortcuts"
          :key="shortcut.key"
          :data-key="shortcut.key"
          type="button"
          class="game-shortcut"
          :disabled="shortcut.disabled || shortcutsBlocked"
          :title="shortcut.disabled ? 'Disabled in the game menu' : shortcut.heading || undefined"
          @click="triggerKey(shortcut.key)"
        >
          <span>{{ shortcut.label }}</span>
          <kbd v-if="shortcut.hasLabel && shortcut.keyLabel">{{ shortcut.keyLabel }}</kbd>
        </button>
      </div>
    </template>
  </UiDialog>
  <UiDialog
    v-model:open="recordOpen"
    title="Save as game test"
    size="sm"
    data-testid="record-dialog"
  >
    <form :id="recordFormId" class="record-form" method="dialog" @submit.prevent="onRecordSave">
      <label for="record-name">Name</label>
      <UiInput
        ref="recordNameField"
        id="record-name"
        v-model="recordName"
        data-testid="record-name"
        maxlength="60"
        autocomplete="off"
        placeholder="what this playthrough proves"
      />
      <fieldset v-if="recordSuggestions.length" class="record-assertions">
        <legend>Assertions from this playthrough</legend>
        <label
          v-for="suggestion in recordSuggestions"
          :key="suggestion.id"
          class="record-assertion"
        >
          <input
            v-model="suggestion.selected"
            type="checkbox"
            :data-testid="`record-check-${suggestion.id}`"
          />
          {{ suggestion.label }}
        </label>
      </fieldset>
      <UiBanner v-if="recordError" tone="danger" data-testid="record-save-error">
        {{ recordError }}
      </UiBanner>
    </form>
    <template #footer>
      <UiButton
        data-testid="record-save-cancel"
        :disabled="recordSaving"
        @click="recordOpen = false"
      >
        Discard
      </UiButton>
      <UiButton
        type="submit"
        :form="recordFormId"
        variant="primary"
        data-testid="record-save"
        :disabled="recordSaving"
      >
        {{ recordSaving ? "Saving…" : "Save test" }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
/* The Home nav: the wordmark left, quiet standIn actions right, full width. */
.header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  align-self: stretch;
  box-sizing: border-box;
  min-height: 48px;
  margin-bottom: var(--space-4);
  padding: 0 var(--space-8);
  border-bottom: 1px solid var(--hairline);
}
.game-nav {
  display: flex;
  align-items: center;
  gap: var(--space-1);
}
.publisher {
  color: var(--ink);
  font: var(--weight-bold) var(--text-md) / var(--leading) var(--font-mono);
  letter-spacing: 0.12em;
  text-decoration: none;
  white-space: nowrap;
}
.publisher > span {
  color: var(--ink-3);
}
a.publisher:hover > span {
  color: var(--ink-2);
}
/* GitHub is a link, drawn as the standIn small button beside it. */
.repo-link {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--control-h-sm);
  box-sizing: border-box;
  padding: 0 var(--space-4);
  border-radius: var(--radius);
  color: var(--ink-2);
  font: var(--weight-semibold) var(--text-sm) / var(--leading-tight) var(--font-sans);
  text-decoration: none;
  transition:
    background-color var(--duration-fast) var(--ease-out),
    color var(--duration-fast) var(--ease-out);
}
.repo-link:hover {
  color: var(--ink);
  background: var(--surface-3);
}
.repo-link svg {
  flex: none;
}
@media (pointer: coarse) {
  .repo-link {
    min-height: var(--control-h-touch);
  }
}
@media (max-width: 600px) {
  .header {
    padding: 0 var(--space-4);
    margin-bottom: var(--space-5);
  }
  .repo-link {
    width: var(--control-h-touch);
    justify-content: center;
    padding: 0;
  }
  .repo-link span {
    display: none;
  }
}
/* The narrowest phones keep the wordmark and three icon buttons on one row. */
@media (max-width: 420px) {
  .game-nav :deep(.ui-btn__label) {
    display: none;
  }
}

/* Notices sit between the bar and the stage; the stage re-fits around them. */
.shell-notices {
  position: relative;
  z-index: calc(var(--z-dock) + 1);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  flex: none;
  /* The band spans the window; only the notices themselves take clicks. */
  pointer-events: none;
}
.shell-notices > * {
  pointer-events: auto;
}
@media (max-width: 600px) {
  .shell-notices--asking {
    z-index: calc(var(--z-dock) - 1);
  }
}
/* Native dialogs stay mounted while closed and open on the top layer.
   Only in-flow notices reserve space between the bar and the game. */
.shell-notices:has(> :not(dialog)) {
  padding: var(--space-2) var(--space-4);
}
/* Under the bar, where the arrow is. */
.room-stays {
  inset: calc(var(--space-9) + var(--space-3)) var(--space-3) auto;
  margin: 0 auto;
  background: var(--surface-2);
}
.short-notes-anchor {
  position: relative;
  z-index: calc(var(--z-dock) + 1);
  flex: none;
  height: 0;
  pointer-events: none;
}
/* Desktop notices fit over Parts to leave the editor controls clear. */
.short-notes {
  position: absolute;
  top: var(--space-2);
  left: var(--space-2);
  display: grid;
  gap: var(--space-2);
  width: 236px;
  max-width: calc(100% - var(--space-4));
}
.short-note {
  box-sizing: border-box;
  margin: 0;
  align-items: flex-start;
  background: var(--surface-2);
  pointer-events: auto;
}
@media (max-width: 1280px) {
  .short-notes {
    width: 164px;
  }
}
/* Phones keep the toolbar and Edit/Game toggle clear: the note sits at the bottom. */
@media (max-width: 600px) {
  .short-notes {
    position: fixed;
    top: auto;
    /* The workspace's thin status bar owns the bottom edge in Create. */
    bottom: calc(
      var(--workspace-status-h, 0px) + var(--space-3) + env(safe-area-inset-bottom, 0px)
    );
    width: calc(100% - var(--space-4));
  }
  /* The Agent ends in its message box and Send: there the note sits under the Agent's own bar. */
  :global(.shell:has(.agent-open) .short-notes) {
    top: calc(var(--shell-bar-h) + var(--control-h-touch) + var(--space-4));
    bottom: auto;
  }
}
.notice-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
  margin-top: var(--space-3);
}
.recording-bar {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--danger-line);
  border-radius: var(--radius-lg);
  color: var(--ink);
  background: var(--danger-soft);
  font-size: var(--text-sm);
}
.recording-dot {
  width: 10px;
  height: 10px;
  border-radius: var(--radius-pill);
  background: var(--danger);
  animation: recording-pulse 1.2s ease-in-out infinite;
}
@keyframes recording-pulse {
  50% {
    opacity: 0.25;
  }
}

.record-form {
  display: grid;
  gap: var(--space-2);
}
.record-form > label {
  color: var(--ink-2);
  font-size: var(--text-sm);
}
.record-assertions {
  max-height: 220px;
  margin: 0;
  overflow-y: auto;
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-lg);
}
.record-assertion {
  display: block;
  margin: var(--space-1) 0;
  font-size: var(--text-sm);
}

.controls-hint {
  margin: var(--space-1) var(--space-1) var(--space-4);
  color: var(--ink-2);
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.shortcut-list {
  display: grid;
  gap: var(--space-1);
}
.game-shortcut {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: var(--space-5);
  width: 100%;
  min-height: var(--control-h-touch);
  padding: var(--space-3) var(--space-4);
  border: 1px solid transparent;
  border-radius: var(--radius);
  color: var(--ink);
  background: var(--surface-2);
  font: var(--text-md) / var(--leading-tight) var(--font-sans);
  text-align: left;
  cursor: pointer;
}
.game-shortcut:hover:not(:disabled) {
  border-color: var(--hairline-strong);
  background: var(--surface-3);
}
.game-shortcut:disabled {
  opacity: 0.45;
  cursor: default;
}
.game-shortcut kbd {
  color: var(--action);
  font: var(--text-xs) var(--font-mono);
  white-space: nowrap;
}
</style>
