<script setup lang="ts">
import {
  numberedLabel,
  documentLabel,
  numberedSlot,
} from "../../../../src/logic/numberedLabels.ts";
import { gameRoomMenu } from "../../play/roomActionMenu.ts";
import UiDialog from "../../ui/UiDialog.vue";
import GuidedAdd from "./GuidedAdd.vue";
import { ROOM_ACTION_LABELS } from "./guidedActions.ts";
import ContextActions from "./ContextActions.vue";
import { emptyCommandContext, useOptionalCommands } from "../../shell/commands/commandContext.ts";
import { keyLabel } from "../../ui/keyLabel.ts";
import TestRunChip from "./TestRunChip.vue";
import { VOCABULARY } from "../../../../src/vocabulary.ts";
import "./workspace.css";
import {
  computed,
  defineAsyncComponent,
  onBeforeUnmount,
  ref,
  type ComponentPublicInstance,
  watch,
} from "vue";
import { layoutDragging } from "../../play/layoutDrag.ts";
import { usePresentation } from "../../play/usePresentation.ts";
import { useGamePalette, useGamePaletteVars } from "../../render/useGamePalette.ts";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useCreateWorkspace } from "../../shell/useCreateWorkspace.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { openExplainer } from "../../ui/explain.ts";
import UiButton from "../../ui/UiButton.vue";
import RoomGenerationSetting from "../../home/RoomGenerationSetting.vue";
import UiChip from "../../ui/UiChip.vue";
import UiIconButton from "../../ui/UiIconButton.vue";
import UiSheet from "../../ui/UiSheet.vue";
import ActionMenu from "../../ui/ActionMenu.vue";
import PartsList from "./PartsList.vue";
import { splitWidth } from "./splitWidth.ts";
import OtherTabNotice from "../../shell/OtherTabNotice.vue";
import EditorLoading from "./EditorLoading.vue";
import ProjectTabs from "../host/ProjectTabs.vue";
import { useWorkspaceDebug, type LogicEditorHandle } from "./useWorkspaceDebug.ts";
import { useWorkspaceSession, type WorkspaceSessionHooks } from "./useWorkspaceSession.ts";
import { keptEditsNotice } from "./workspacePending.ts";
import { useWorkspaceParts } from "./useWorkspaceParts.ts";
import { useWorkspaceLaunches } from "./useWorkspaceLaunches.ts";
import { useWorkspaceRenumber } from "./useWorkspaceRenumber.ts";
import WorkspaceHistoryDrawer from "./WorkspaceHistoryDrawer.vue";

const props = defineProps<{ creating: boolean }>();
const ChangeNumberDialog = defineAsyncComponent(() => import("./ChangeNumberDialog.vue"));
const WaitingEditChoice = defineAsyncComponent({
  loader: () => import("./WaitingEditChoice.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const DocumentEditor = defineAsyncComponent({
  loader: () => import("./DocumentEditor.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const ImageReferencePanel = defineAsyncComponent(
  () => import("../creative/ImageReferencePanel.vue"),
);
const SoundPanel = defineAsyncComponent({
  loader: () => import("./SoundPanel.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const SoundImport = defineAsyncComponent(() => import("../sound/SoundImport.vue"));
const WordsEditor = defineAsyncComponent({
  loader: () => import("./WordsEditor.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const TableEditor = defineAsyncComponent({
  loader: () => import("./TableEditor.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const PictureStudio = defineAsyncComponent({
  loader: () => import("../PictureStudio.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const ViewStudio = defineAsyncComponent({
  loader: () => import("../view/ViewStudio.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const LogicEditor = defineAsyncComponent({
  loader: () => import("./LogicEditor.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const DebugPanel = defineAsyncComponent(() => import("./WorkspaceDebugPanel.vue"));
const DebugControls = defineAsyncComponent(() => import("./WorkspaceDebugControls.vue"));
const StudioKeySheet = defineAsyncComponent(() => import("../StudioKeySheet.vue"));
const ReferencesTab = defineAsyncComponent({
  loader: () => import("./ReferencesTab.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const GameStateTab = defineAsyncComponent({
  loader: () => import("./GameStateTab.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const MessagesTab = defineAsyncComponent({
  loader: () => import("./MessagesTab.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const LaunchEditor = defineAsyncComponent({
  loader: () => import("./LaunchEditor.vue"),
  loadingComponent: EditorLoading,
  delay: 0,
});
const engine = useEngineApi();
const profile = computed(() => engine.roomMap.resources.value.profile!);
const workspace = useCreateWorkspace();
const editor = useWorkspaceEditor();
const studioUndoSteps = new Map<string, (direction: "undo" | "redo") => boolean>();
const workspaceStep = editor.step;
editor.step = async (direction, review) => {
  const key = editor.selected.value;
  if (
    (key?.startsWith("picture:") || key?.startsWith("view:")) &&
    studioUndoSteps.get(key)?.(direction)
  )
    return;
  await workspaceStep(direction, review);
};
// Vue calls a function ref on every patch of its element; writing the same element to the
// shallowRef again triggers nothing, so PICTURE editor moves only when the row mounts or unmounts.
function setContextTarget(element: Element | ComponentPublicInstance | null): void {
  editor.contextTarget.value = element instanceof HTMLElement ? element : null;
}
const commands = useOptionalCommands();
const presentation = usePresentation();
useGamePaletteVars(() => props.creating);
const gamePalette = useGamePalette();
const InspectPanel = defineAsyncComponent(() => import("../../inspector/InspectPanel.vue"));
const updateHooks: WorkspaceSessionHooks = {};
const project = useWorkspaceSession({
  engine,
  editor,
  profile: () => profile.value,
  palette: gamePalette,
  updateHooks,
});
const {
  debug,
  logicEditors,
  reveal: revealDebug,
  toggleBreakpoint,
  armRun,
} = useWorkspaceDebug({
  creating: () => props.creating,
  engine,
  editor,
  snapshot: project.snapshot,
  profile: () => profile.value.id,
});
updateHooks.armRun = armRun;
updateHooks.debugStopped = () => !!debug.value?.stopped.value;
const parts = useWorkspaceParts({
  creating: () => props.creating,
  engine,
  editor,
  workspace,
  project,
  profile: () => profile.value,
  breakpointCount: () => debug.value?.state.breakpoints.length ?? 0,
});
updateHooks.revealProblem = parts.revealProblem;
const launches = useWorkspaceLaunches({
  creating: () => props.creating,
  engine,
  editor,
  project,
  parts,
  profile: () => profile.value,
  debug,
});
updateHooks.runSelectedLaunch = launches.runSelectedLaunch;
const numbering = useWorkspaceRenumber({ engine, editor, project, parts, launches });
const {
  session,
  snapshot,
  languageSnapshot,
  historyState,
  draftMembership,
  editorEpoch,
  sessionOpen,
  writeConflict,
  waitingEdits,
  unknownEdits,
  closedTabEdits,
  combinedEdits,
  overlappingEdits,
  chooseWaitingEdit,
  separateCombinedEdit,
  editingPaused,
  actionBusy,
  imageBusy,
  imagePanel,
  imageGenerate,
  traceUnderlays,
  container,
  revision,
  files,
  workingDocuments,
  textTables,
  diagnostics,
  roomGeneration,
  content,
  native,
  text,
  soundBytes,
  soundTempo,
  stagedRequest,
  edit,
  editRoom,
  editView,
  editSound,
  endTyping,
  refresh,
  draftChanged,
  retrySave,
  goToBuildError,
  workingSnapshot,
  missingRoomNotice,
  buildErrorNotice,
  restartNotice,
  restoreVersion,
  nameVersion,
  clearVersionName,
} = project;
const {
  groups,
  thumbnails,
  tabRows,
  statusMeta,
  currentRoomLabel,
  viewThumbnails,
  guidedSounds,
  guidedKind,
  guidedCommand,
  guidedAdded,
  guidedSnapshot,
  pickRoomAction,
  unknownSentence,
  logicLocation,
  documentLocation,
  revealProblem,
  openWordLogic,
  revealFigure,
  unseenObjects,
  showObject,
  wordResponse,
  wordChange,
  guidedAction,
  deleteRoomTests,
  partRemovalReview,
  confirmPartRemoval,
  deletePart,
  roomName,
  add,
  openPart,
  nameState,
  renameRoom,
  renamingRoom,
  musicDrop,
  musicDropTarget,
  addImportedSound,
} = parts;
const {
  launchRecovery,
  repairSavedLaunches,
  livePreview,
  pictureWalks,
  viewContexts,
  viewUsages,
  selectedRoom,
  unusedArt,
  contextRow,
  contextActions,
  returnRoom,
  visitingRoom,
  visitBusy,
  backToGame,
  previewCyclers,
  playHere,
  figures,
  visiblePlacementPreviews,
  placeFigure,
  roomPictureBytes,
  allRooms,
  parsedInventory,
  roomLaunches,
  roomSelectedLaunch,
  editRoomLaunches,
  selectRoomLaunch,
} = launches;
const {
  numberDialog,
  numberResource,
  numberSnapshot,
  numberError,
  numberRestart,
  numberedPart,
  changeNumber,
  applyNumber,
} = numbering;
const { phoneFrame } = editor;
watch(phoneFrame, () => {
  editor.partsOpen.value = false;
});
// With no part open, a phone shows the parts to choose from. A new room's name keeps the list open,
// and a game that stopped has a note under it.
watch(
  [() => props.creating && editor.selected.value === undefined, engine.gameStop],
  ([choosing, stop], [chose]) => {
    if (!phoneFrame.value || renamingRoom.value !== undefined) return;
    if (stop) editor.partsOpen.value = false;
    else if (choosing !== chose) editor.partsOpen.value = choosing;
  },
  { immediate: true },
);
// A temporary fold never writes the saved dock setting. Opening Parts beside the Agent lasts only while the Agent is open.
/**
 * The waiting parts to name in the notice. An open choice speaks for itself, so they are named
 * again once it is made.
 */
const waitingElsewhere = computed(() =>
  waitingEdits.value.includes(editor.selected.value ?? "") ? [] : waitingEdits.value,
);
/** Combined text parts to name. They wait their turn while a choice is open. */
const combinedShown = computed(() =>
  waitingEdits.value.includes(editor.selected.value ?? "") ? [] : combinedEdits.value,
);
/** The combined part that Undo sets apart: the open one, or else the first. */
const combinedTarget = computed(() =>
  combinedShown.value.includes(editor.selected.value ?? "")
    ? editor.selected.value!
    : combinedShown.value[0],
);
const keptEdits = computed(() =>
  keptEditsNotice(
    waitingElsewhere.value,
    overlappingEdits.value,
    unknownEdits.value,
    combinedShown.value,
  ),
);
/** Undo a combination: the creator's own text waits beside the game's, and the choice opens. */
function undoCombined(key: string): void {
  separateCombinedEdit(key);
  if (waitingEdits.value.includes(key)) openChoice(key);
}
/** Show the choice. A part the game deleted has no editor to load, so only the tab opens. */
function openChoice(key: string): void {
  editor.open(key);
  if (phoneFrame.value) editor.partsOpen.value = false;
}
// When a part starts to wait and no part is open, its choice opens. A tab the creator closes
// stays closed: the part keeps its mark in the parts list.
watch(
  [waitingEdits, () => props.creating],
  ([waiting, creating]) => {
    if (creating && waiting[0] !== undefined && !editor.selected.value) openChoice(waiting[0]);
  },
  { immediate: true },
);
/** The game's parts, read once per game version while a choice can show them. */
const gameDocuments = computed(() =>
  waitingEdits.value.length ? (snapshot.value?.documents() ?? {}) : {},
);
/** Both versions of each waiting part, and the parts its edit was made together with. */
const waitingChoices = computed(() => {
  const drafts = waitingEdits.value.length ? session.value?.drafts() : undefined;
  return Object.fromEntries(
    (drafts?.waiting() ?? []).map(({ key, content }) => [
      key,
      {
        edit: content,
        changed: !unknownEdits.value.includes(key),
        game: snapshot.value?.read(key)?.content,
        editedWith: drafts!.editedWith(key).map((other) => documentLabel(other)),
      },
    ]),
  );
});
const editorShown = computed(
  () =>
    props.creating && !!editor.selected.value && !(phoneFrame.value && editor.phonePlaytest.value),
);
/** With no editor to show it, an error stands under the game. */
const errorHome = computed(() => (editorShown.value ? "#workspace-status-left" : ".play-area"));
/** The open editor hides the game: in Focus, or on a phone showing Edit. */
const gameHidden = computed(
  () =>
    props.creating &&
    editor.selected.value !== undefined &&
    (phoneFrame.value ? !editor.phonePlaytest.value : editor.focus.value),
);
const autoFoldParts = computed(
  () => props.creating && workspace.compactAgent.value && !editor.partsOpen.value,
);
const partsVisible = computed(
  () =>
    props.creating &&
    !editor.focus.value &&
    !autoFoldParts.value &&
    (!workspace.collapsed.left || editor.partsOpen.value),
);
const stacked = computed(() => phoneFrame.value || editor.stackedLayout.value);
/** The ⋯ menu's rare actions for the open tab, plus the frame's own. */
const gameDetailsOpen = ref(false);
const openGameDetails = (): void => {
  gameDetailsOpen.value = true;
};
editor.openGameDetails.value = openGameDetails;
const frameMenuItems = computed(() => {
  const key = editor.selected.value;
  const items = [...(key ? (editor.frameActions.value[key]?.() ?? []) : [])];
  if (numberedPart.value)
    items.push({
      id: "number",
      label: "Change number…",
      testId: "workspace-more-number",
      disabled: editingPaused.value || actionBusy.value,
      title: editingPaused.value
        ? "Editing is paused. Download your unsaved edits, then reload."
        : undefined,
      run: changeNumber,
    });
  if (editor.kind.value === "logic") {
    const id = `logic.format.${editor.selected.value}`;
    items.push({
      id: "format",
      label: "Format document",
      testId: "workspace-more-format",
      disabled: editingPaused.value || actionBusy.value || !commands?.enabled(id),
      title: editingPaused.value
        ? "Editing is paused. Download your unsaved edits, then reload."
        : undefined,
      run: () => commands?.execute(id),
    });
  }
  // A phone's row of tabs has no room for the buttons.
  if (phoneFrame.value)
    items.push({
      id: "keys",
      label: "Keyboard shortcuts",
      testId: "workspace-keys",
      disabled: undefined,
      title: undefined,
      run: () => (editor.keysOpen.value = true),
    });
  items.push(
    {
      id: "details",
      label: "Details…",
      testId: "workspace-more-details",
      disabled: undefined,
      title: undefined,
      run: openGameDetails,
    },
    {
      id: "history",
      label: "History",
      testId: "workspace-more-history",
      disabled: undefined,
      title: undefined,
      run: () => (editor.history.value = true),
    },
  );
  return items;
});
/** One shortcut sheet for the workspace, opened at the tab's own section or global shortcuts. */
const registeredKeySheet = computed(() => {
  const key = editor.selected.value;
  return key ? editor.keySheets.value[key]?.() : undefined;
});
const keySheet = computed(() => {
  if (registeredKeySheet.value) return registeredKeySheet.value;
  const groups = new Map<string, { keys: readonly string[]; does: string }[]>();
  const addRow = (section: string, keys: readonly string[], does: string): void => {
    const list = groups.get(section) ?? [];
    list.push({ keys, does });
    groups.set(section, list);
  };
  const commandContext = emptyCommandContext();
  for (const command of commands?.commands.value ?? []) {
    if (!command.keys?.length || command.id === "overlay.close") continue;
    const section = command.category ?? "Workspace";
    addRow(
      section,
      command.keys.map((binding) => keyLabel(binding.key)),
      typeof command.title === "function" ? command.title(commandContext) : command.title,
    );
  }
  if (!groups.size) {
    addRow("Workspace", [keyLabel("Mod+P")], "Quick open");
    addRow("Workspace", [keyLabel("Mod+Shift+P")], "Command palette");
    addRow("Workspace", [keyLabel("Mod+B")], "Toggle parts list");
    addRow("Workspace", [keyLabel("Mod+I")], "Agent");
  }
  return {
    name: "Workspace",
    where: "Keys work anywhere in Create. Text fields take typing.",
    sections: [...groups.entries()].map(([title, rows]) => ({ title, rows })),
  };
});
/** The keys dot in the game bar: on while the game has focus. */
const gameFocused = ref(false);
function trackGameFocus(): void {
  gameFocused.value = !!document.querySelector(".play-area")?.contains(document.activeElement);
}
document.addEventListener("focusin", trackGameFocus);
document.addEventListener("focusout", trackGameFocus);
function focusGameInput(): void {
  document.getElementById("game-command")?.focus();
}
let endResize: (() => void) | undefined;
function resize(event: PointerEvent): void {
  endResize?.();
  const target = event.currentTarget as HTMLElement;
  const host = target.parentElement!;
  target.setPointerCapture(event.pointerId);
  const area = host.getBoundingClientRect();
  const usableWidth = splitWidth(host);
  let value = editor.effectiveSplit.value;
  let frame = 0;
  layoutDragging.value = true;
  host.classList.add("is-resizing");
  const paint = () => {
    frame = 0;
    host.style.setProperty("--workspace-game", `minmax(var(--workspace-game-min), ${value}fr)`);
    host.style.setProperty(
      "--workspace-edit",
      `minmax(var(--workspace-edit-min), ${100 - value}fr)`,
    );
  };
  const move = (e: PointerEvent) => {
    value = Math.min(
      75,
      Math.max(
        25,
        stacked.value
          ? (100 * (e.clientY - area.top)) / area.height
          : (100 * (e.clientX - area.left)) / usableWidth,
      ),
    );
    if (!frame) frame = requestAnimationFrame(paint);
  };
  const end = () => {
    cancelAnimationFrame(frame);
    editor.resize(value);
    host.classList.remove("is-resizing");
    layoutDragging.value = false;
    target.removeEventListener("pointermove", move);
    target.removeEventListener("pointerup", end);
    target.removeEventListener("pointercancel", end);
    target.removeEventListener("lostpointercapture", end);
    endResize = undefined;
  };
  endResize = end;
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerup", end);
  target.addEventListener("pointercancel", end);
  target.addEventListener("lostpointercapture", end);
}
// History and the Inspector share the right edge, so opening one closes the other.
watch(editor.history, (open) => {
  if (open) presentation.debugOpen.value = false;
});
watch(
  presentation.debugOpen,
  (open) => {
    if (open) editor.history.value = false;
  },
  { immediate: true },
);
let lastEscape = 0;
function escape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !props.creating || !editor.focus.value) return;
  if (
    openExplainer.value !== null ||
    [
      ...document.querySelectorAll(
        'dialog[open], [role="menu"], .suggest-widget.visible, .monaco-hover, .workspace-guided__form, .words-choice, .word-suggestion',
      ),
    ].some((popover) => popover.getClientRects().length > 0)
  ) {
    lastEscape = 0;
    return;
  }
  const now = Date.now();
  if (now - lastEscape < 700) {
    editor.toggleFocus();
    event.preventDefault();
    event.stopImmediatePropagation();
    lastEscape = 0;
  } else lastEscape = now;
}
window.addEventListener("keydown", escape, true);
onBeforeUnmount(() => {
  editor.step = workspaceStep;
  if (editor.openGameDetails.value === openGameDetails) editor.openGameDetails.value = undefined;
  studioUndoSteps.clear();
  document.removeEventListener("focusin", trackGameFocus);
  document.removeEventListener("focusout", trackGameFocus);
  endResize?.();
  window.removeEventListener("keydown", escape, true);
});
</script>

<template>
  <UiDialog
    :open="!!editor.removalReview.value"
    title="Remove room"
    @update:open="
      (value) => {
        if (!value) editor.removalReview.value = undefined;
      }
    "
  >
    <p v-for="message in editor.removalReview.value?.messages" :key="message">{{ message }}</p>
    <template #footer>
      <UiButton variant="ghost" @click="editor.removalReview.value = undefined">Cancel</UiButton>
      <UiButton
        :disabled="editor.busy.value || editingPaused"
        @click="editor.step('undo', editor.removalReview.value)"
        >Remove anyway</UiButton
      >
    </template>
  </UiDialog>
  <UiDialog
    :open="!!partRemovalReview"
    :title="
      partRemovalReview?.room === undefined
        ? `Delete ${documentLabel(partRemovalReview?.key ?? '')}`
        : 'Delete room'
    "
    size="sm"
    @update:open="
      (value) => {
        if (!value) partRemovalReview = undefined;
      }
    "
  >
    <p v-if="partRemovalReview?.room !== undefined">
      Delete {{ numberedLabel("room", partRemovalReview.room, { rooms: allRooms }) }}?
    </p>
    <label v-if="partRemovalReview?.room !== undefined">
      <input v-model="deleteRoomTests" type="checkbox" />
      Also delete tests that use this room<span v-if="partRemovalReview.plan.testCount">
        ({{ partRemovalReview.plan.testCount }}
        {{ partRemovalReview.plan.testCount === 1 ? "test" : "tests" }})</span
      >
    </label>
    <p v-if="partRemovalReview?.room !== undefined && !deleteRoomTests">
      Tests that use this room will fail when run.
    </p>
    <p v-if="partRemovalReview?.plan.testNotice">{{ partRemovalReview.plan.testNotice }}</p>
    <p v-for="message in partRemovalReview?.plan.messages" :key="message">{{ message }}</p>
    <p v-if="partRemovalReview?.plan.problems.length">
      These will show as problems until you change them.
    </p>
    <p v-for="message in partRemovalReview?.plan.metadata" :key="message">{{ message }}</p>
    <template #footer>
      <UiButton variant="ghost" @click="partRemovalReview = undefined">Cancel</UiButton>
      <UiButton
        :disabled="editingPaused || actionBusy"
        :title="
          editingPaused
            ? 'Editing is paused. Download your unsaved edits, then reload.'
            : actionBusy
              ? 'Wait for the current change to finish.'
              : ''
        "
        @click="confirmPartRemoval"
        >Delete</UiButton
      >
    </template>
  </UiDialog>
  <div
    v-if="creating && phoneFrame && editor.selected.value"
    class="workspace-phone-toggle"
    role="group"
    aria-label="Workspace view"
  >
    <UiButton
      size="sm"
      variant="ghost"
      :aria-pressed="!editor.phonePlaytest.value"
      @click="editor.phonePlaytest.value = false"
      >Edit</UiButton
    >
    <UiButton
      size="sm"
      variant="ghost"
      :aria-pressed="editor.phonePlaytest.value"
      @click="editor.phonePlaytest.value = true"
      >Game</UiButton
    >
  </div>
  <UiSheet
    v-if="creating"
    v-model:open="presentation.debugOpen.value"
    title="Inspector"
    aria-label="Game inspector"
    flush
    class="workspace-drawer"
  >
    <InspectPanel />
  </UiSheet>
  <PartsList
    :data-analysis="engine.roomMap.analysisStatus.value"
    :active="partsVisible"
    :read-only="editingPaused || actionBusy"
    :class="{ 'parts-list--open': editor.partsOpen.value, 'parts-list--auto-fold': autoFoldParts }"
    v-show="partsVisible"
    :pending="draftMembership"
    :bindings="typeof content('bindings') === 'string' ? String(content('bindings')) : undefined"
    :groups="groups"
    :selected="editor.selected.value"
    :thumbnails="thumbnails"
    :views="viewThumbnails"
    :profile="profile"
    :rename-room="renamingRoom"
    @open="(key, room) => openPart(key, room)"
    @add="add"
    :name-state="nameState"
    @rename="renameRoom"
    @rename-cancel="renamingRoom = undefined"
    @remove="deletePart"
    @number="
      (key, room) => {
        openPart(key, room);
        changeNumber();
      }
    "
  />
  <div
    v-show="creating && editor.selected.value && !editor.focus.value && !phoneFrame"
    class="workspace-splitter"
    role="separator"
    :aria-label="stacked ? 'Editor height' : 'Editor width'"
    :aria-orientation="stacked ? 'horizontal' : 'vertical'"
    tabindex="0"
    :aria-valuenow="Math.round(editor.effectiveSplit.value)"
    aria-valuemin="25"
    aria-valuemax="75"
    @pointerdown="resize"
    @keydown.left.prevent="editor.resize(editor.effectiveSplit.value - 2)"
    @keydown.right.prevent="editor.resize(editor.effectiveSplit.value + 2)"
    @keydown.up.prevent="editor.resize(editor.effectiveSplit.value - 2)"
    @keydown.down.prevent="editor.resize(editor.effectiveSplit.value + 2)"
  ></div>
  <Teleport defer to=".play-area"
    ><UiButton
      v-if="creating && unknownSentence"
      size="sm"
      variant="primary"
      class="workspace-teach"
      @click="wordResponse(unknownSentence.room, unknownSentence.text)"
      >Teach this</UiButton
    ></Teleport
  >
  <Teleport defer to=".play-area">
    <div v-if="creating" class="workspace-game-bar" data-testid="workspace-game-bar">
      <span class="workspace-game-bar__where"
        ><span class="workspace-game-bar__room" data-testid="workspace-room">{{
          currentRoomLabel
        }}</span
        ><TestRunChip
      /></span>
      <UiButton
        v-if="visitingRoom !== undefined && returnRoom !== undefined"
        size="sm"
        variant="ghost"
        :disabled="visitBusy"
        :title="visitBusy ? 'Entering the room' : ''"
        @click="backToGame()"
        >Back to {{ numberedLabel("room", returnRoom, { rooms: allRooms }) }}</UiButton
      >
      <button
        type="button"
        class="workspace-game-keys"
        :class="{ on: gameFocused }"
        :title="gameFocused ? 'Shift+Tab leaves the game' : undefined"
        data-testid="workspace-game-keys"
        @click="focusGameInput"
      >
        <span class="led" aria-hidden="true"></span>
        <span>{{ gameFocused ? "Keys go to the game" : "Click the game to play" }}</span>
      </button>
    </div>
  </Teleport>
  <UiDialog
    v-model:open="gameDetailsOpen"
    title="Game details"
    size="sm"
    data-testid="workspace-game-details"
  >
    <RoomGenerationSetting
      v-if="engine.currentGame()?.projectId"
      :project-id="engine.currentGame()!.projectId!"
      :enabled="roomGeneration"
      :disabled="writeConflict"
    />
  </UiDialog>
  <section
    v-show="editorShown"
    class="workspace-editor"
    :class="{ 'workspace-editor--focus': editor.focus.value }"
    data-testid="workspace-editor"
    data-shell-keys
  >
    <header class="workspace-editor__header">
      <ProjectTabs
        pending
        :tabs="tabRows"
        :selected-key="editor.selected.value ?? null"
        @select="(key) => openPart(key, undefined, 'select-tab')"
        @close="editor.close"
      />
      <div class="workspace-frame-controls">
        <button
          v-if="editor.focus.value && !phoneFrame"
          type="button"
          class="workspace-game-chip"
          data-testid="workspace-show-game"
          @click="editor.toggleFocus"
        >
          Game · {{ numberedSlot("room", engine.roomMap.currentRoom.value ?? 0) }} · Show
        </button>
        <UiIconButton
          v-if="!phoneFrame"
          icon="columns"
          size="sm"
          label="Side by side"
          data-testid="workspace-layout"
          :aria-pressed="editor.splitAxis.value === 'horizontal'"
          :title="editor.narrowFrame.value ? 'Side by side needs a wider window' : 'Side by side'"
          :disabled="editor.narrowFrame.value"
          @click="
            editor.setSplitAxis(editor.splitAxis.value === 'horizontal' ? 'vertical' : 'horizontal')
          "
        />
        <UiIconButton
          v-if="!phoneFrame"
          icon="keyboard"
          size="sm"
          label="Keyboard shortcuts"
          data-testid="workspace-keys"
          :aria-keyshortcuts="registeredKeySheet ? '?' : undefined"
          aria-haspopup="dialog"
          @click="editor.keysOpen.value = true"
        />
        <UiIconButton
          v-if="!phoneFrame"
          icon="expand"
          size="sm"
          label="Focus"
          :title="VOCABULARY.focus.help"
          data-testid="workspace-focus"
          :aria-pressed="editor.focus.value"
          @click="editor.toggleFocus"
        />
        <ActionMenu
          label="More actions"
          test-id="workspace-more"
          icon-only
          icon="ellipsis"
          size="sm"
        >
          <button
            v-for="item in frameMenuItems"
            :key="item.id"
            type="button"
            role="menuitem"
            :data-testid="item.testId ?? `workspace-more-${item.id}`"
            :disabled="item.disabled"
            :title="item.title"
            @click="item.run()"
          >
            {{ item.label }}
          </button>
        </ActionMenu>
      </div>
    </header>
    <ChangeNumberDialog
      v-if="numberDialog && numberSnapshot"
      v-model:open="numberDialog"
      :snapshot="numberSnapshot"
      :resource="numberResource"
      :profile
      :busy="actionBusy || editingPaused"
      :error="numberError"
      :restart-required="numberRestart"
      @change="applyNumber"
    />
    <div
      v-if="contextRow && !waitingChoices[editor.selected.value ?? '']"
      class="workspace-context"
      data-testid="workspace-context"
    >
      <DebugControls v-if="debug?.stopped.value" :debug="debug" />
      <UiChip v-if="editor.debugStatus.value" tone="warn" data-testid="workspace-debug-status">{{
        editor.debugStatus.value
      }}</UiChip>
      <GuidedAdd
        v-if="
          (editor.kind.value === 'logic' || editor.kind.value === 'picture') &&
          selectedRoom !== undefined &&
          snapshot
        "
        :key="guidedAdded"
        v-model:action="guidedKind"
        :room="selectedRoom"
        :initial-command="guidedCommand"
        :busy="actionBusy || editingPaused"
        :snapshot="guidedSnapshot ?? snapshot"
        :profile-id="profile.id"
        :groups
        :thumbnails
        :views="viewThumbnails"
        :sounds="guidedSounds"
        :game-files="files"
        :new-room="() => guidedAction({ kind: 'add-room', title: '' }, { stay: true })"
        @add="guidedAction"
        @change="editor.error.value = ''"
      />
      <ContextActions v-if="contextActions.length" :actions="contextActions" />
      <span v-if="unusedArt" class="workspace-context__note" data-testid="workspace-unused"
        >Not used by a room yet</span
      >
      <!-- The open editor's own context (the picture's drawing place) teleports here. -->
      <span :ref="setContextTarget" class="workspace-context__editor"></span>
      <ImageReferencePanel
        v-if="
          !editingPaused &&
          imagePanel === editor.selected.value &&
          imagePanel?.startsWith('picture:') &&
          session
        "
        :key="imagePanel"
        :session="session"
        :target="imagePanel"
        :profile="profile"
        :generate="imageGenerate"
        active
        :image-revision="snapshot?.version('images') ?? 0"
        :resource-revision="snapshot?.version(imagePanel) ?? 0"
        @close="imagePanel = undefined"
        @busy="imageBusy = $event"
        @changed="
          draftChanged(true);
          refresh();
        "
      />
    </div>
    <OtherTabNotice v-if="engine.state.otherTab && gameHidden" class="workspace-other-tab" />
    <p
      v-if="creating && keptEdits"
      class="workspace-stage-note"
      role="status"
      data-testid="kept-edits"
    >
      <span>{{ keptEdits }}</span>
      <UiButton
        v-if="waitingElsewhere.length"
        size="sm"
        data-testid="kept-edits-open"
        @click="openChoice(waitingElsewhere[0]!)"
        >Open {{ documentLabel(waitingElsewhere[0]!) }}</UiButton
      >
      <UiButton
        v-if="combinedTarget"
        size="sm"
        data-testid="combined-undo"
        :disabled="editingPaused || actionBusy"
        :title="
          editingPaused
            ? 'Editing is paused while another tab has this game.'
            : actionBusy
              ? 'Wait for the current action to finish.'
              : `Keep your edit to ${documentLabel(combinedTarget)} apart from the game's change`
        "
        @click="undoCombined(combinedTarget)"
        >{{
          combinedShown.length > 1 ? `Undo for ${documentLabel(combinedTarget)}` : "Undo"
        }}</UiButton
      >
    </p>
    <!-- Back stays available while the editor fills the workspace. -->
    <p
      v-if="launchRecovery.error"
      class="workspace-error"
      role="alert"
      data-testid="launch-recovery-error"
    >
      {{ launchRecovery.error }}
      <template v-if="launchRecovery.repair === 'room-keys'">
        Repair launches to remove leading zeros from room keys and clear the inputs set by a room
        transition.
      </template>
      <template v-else-if="launchRecovery.repair === 'inputs'">
        Repair launches to remove the inputs set by a room transition.
      </template>
      <UiButton
        v-if="launchRecovery.repair"
        :disabled="editingPaused || actionBusy"
        :title="editingPaused ? 'Editing is paused while another tab has this game.' : ''"
        @click="repairSavedLaunches"
        >Repair launches</UiButton
      >
    </p>
    <div
      v-if="
        visitingRoom !== undefined && returnRoom !== undefined && (editor.focus.value || phoneFrame)
      "
      class="workspace-stage-note"
      data-testid="workspace-visit"
    >
      <span>Visiting {{ numberedLabel("room", visitingRoom, { rooms: allRooms }) }}</span>
      <UiButton
        size="sm"
        variant="ghost"
        :disabled="visitBusy"
        :title="visitBusy ? 'Entering the room' : ''"
        @click="backToGame()"
        >Back to {{ numberedLabel("room", returnRoom, { rooms: allRooms }) }}</UiButton
      >
    </div>
    <Teleport
      v-if="
        creating &&
        editor.error.value &&
        !engine.state.leaving &&
        !editor.exitRefusal.value &&
        engine.state.takeBack !== 'unsaved'
      "
      defer
      :to="editor.history.value ? '#workspace-history-errors' : errorHome"
      :disabled="!editor.history.value && editorShown && !buildErrorNotice"
    >
      <p
        class="workspace-error"
        :class="{ 'workspace-build-error': buildErrorNotice && editorShown }"
        role="alert"
      >
        {{ editor.error.value }}
        <UiButton v-if="buildErrorNotice" size="sm" @click="goToBuildError">Go to error</UiButton>
        <UiButton v-else-if="missingRoomNotice" @click="editor.startFromBeginning"
          >From the beginning</UiButton
        >
        <UiButton v-else-if="restartNotice" @click="editor.update.value?.(true)"
          >Update and restart</UiButton
        >
        <template v-else-if="closedTabEdits.length">
          <UiButton data-testid="closed-tab-download" @click="editor.downloadUnsavedEdits"
            >Download unsaved edits</UiButton
          >
          <UiButton data-testid="closed-tab-discard" @click="editor.discardAsked.value = true"
            >Discard changes</UiButton
          >
        </template>
        <UiButton v-else-if="!writeConflict" @click="retrySave">Retry</UiButton>
      </p>
    </Teleport>
    <div
      v-for="key in editor.retained.value"
      :key="`${key}:${editorEpoch}`"
      v-show="key === editor.selected.value"
      class="workspace-editor__surface"
    >
      <ImageReferencePanel
        v-if="
          !editingPaused &&
          imagePanel === key &&
          session &&
          key.startsWith('view:') &&
          !waitingChoices[key]
        "
        :session="session"
        :target="key"
        :profile="profile"
        :generate="imageGenerate"
        :active="key === editor.selected.value"
        :image-revision="snapshot?.version('images') ?? 0"
        :resource-revision="snapshot?.version(key) ?? 0"
        @close="imagePanel = undefined"
        @busy="imageBusy = $event"
        @changed="
          draftChanged(true);
          refresh();
        "
      />
      <WaitingEditChoice
        v-if="waitingChoices[key] && profile"
        :document-key="key"
        :label="documentLabel(key)"
        :game="waitingChoices[key]!.game"
        :edit="waitingChoices[key]!.edit"
        :changed="waitingChoices[key]!.changed"
        :edited-with="waitingChoices[key]!.editedWith"
        :documents="gameDocuments"
        :profile="profile"
        :paused="
          editingPaused
            ? 'Editing is paused while another tab has this game.'
            : actionBusy
              ? 'Wait for the current action to finish.'
              : ''
        "
        @choose="chooseWaitingEdit(key, $event)"
      />
      <PictureStudio
        :read-only="editingPaused || actionBusy"
        v-else-if="key.startsWith('picture:') && native(key) && profile"
        :active="creating && key === editor.selected.value"
        :figures="key === editor.selected.value ? figures : []"
        @place-figure="placeFigure"
        @reveal-figure="revealFigure"
        @agent-context="editor.setAgentContext(key, $event)"
        :underlay="traceUnderlays[key] ?? null"
        :walk="pictureWalks[key]"
        :current-room-source="
          () => (pictureWalks[key] ? text(`logic:${pictureWalks[key]!.room}`) : undefined)
        "
        :priority-base="livePreview.state?.priorityBase"
        :lesson-session="editor.studioRequests.value[key]?.lesson"
        @room-edit="
          (room, source, bindings, pictureSource) =>
            editRoom(key, room, source, bindings, pictureSource)
        "
        @play-here="playHere"
        @undo-step="studioUndoSteps.set(key, $event)"
        :picture-number="Number(key.split(':')[1])"
        :bytes="native(key)!"
        :authored-source="text(key)"
        :profile="profile"
        :title="tabRows.find((tab) => tab.key === key)?.label ?? key"
        :base-revision="revision"
        :files="files"
        @edit="edit(key, $event)"
      />
      <ViewStudio
        :location="
          editor.agentTarget.value?.resource === key ? editor.agentTarget.value : undefined
        "
        :read-only="editingPaused || actionBusy"
        v-else-if="key.startsWith('view:') && (native(key) || stagedRequest(key)) && profile"
        v-show="imagePanel !== key"
        :active="creating && key === editor.selected.value && imagePanel !== key"
        embedded
        :usage="viewUsages[key] ?? { rooms: [], logics: [], dynamic: false }"
        :rooms="viewContexts[key]?.rooms ?? []"
        :speed="livePreview.state?.vars[10] ?? 2"
        :cyclers="previewCyclers"
        :priority-base="livePreview.state?.priorityBase"
        :staged-reference="stagedRequest(key)?.reference"
        :lesson-session="editor.studioRequests.value[key]?.lesson"
        :view-number="Number(key.split(':')[1])"
        @agent-context="editor.setAgentContext(key, $event)"
        @undo-step="studioUndoSteps.set(key, $event)"
        @use-staged="editView(key, $event)"
        :bytes="stagedRequest(key)?.bytes ?? native(key)!"
        :profile="profile"
        :base-revision="revision"
        :files="files"
        @edit="editView(key, $event)"
      />
      <LogicEditor
        :read-only="editingPaused || actionBusy"
        v-else-if="key.startsWith('logic:') && text(key) !== undefined && snapshot"
        :ref="
          (instance) => {
            if (instance) logicEditors.set(key, instance as unknown as LogicEditorHandle);
            else logicEditors.delete(key);
          }
        "
        :document-key="key"
        :breakpoints="
          debug?.state.breakpoints
            .filter((point) => point.logic === Number(key.slice(6)))
            .map((point) => point.line)
        "
        :stopped-line="
          debug?.position.value?.logic === Number(key.slice(6))
            ? debug.position.value.line
            : undefined
        "
        :running-source="debug?.state.epoch ? debug.runningSource(Number(key.slice(6))) : undefined"
        :debug="debug ?? undefined"
        @breakpoint="toggleBreakpoint(key, $event)"
        :location="logicLocation?.key === key ? logicLocation : undefined"
        :source="text(key)!"
        :snapshot="languageSnapshot ?? snapshot"
        :saved-snapshot="snapshot"
        :profile-id="profile.id"
        :diagnostics
        :active="creating && key === editor.selected.value"
        @edit="edit(key, $event)"
        @typing-end="endTyping"
        @selection="editor.setAgentContext(key, $event)"
      />
      <WordsEditor
        :read-only="editingPaused || actionBusy"
        v-else-if="
          key === 'words' && !textTables.includes(key) && text(key) !== undefined && snapshot
        "
        :source="text(key)!"
        :documents="workingDocuments"
        :snapshot
        :profile="profile"
        :location="documentLocation?.key === key ? documentLocation : undefined"
        :room="engine.roomMap.currentRoom.value ?? 0"
        :active="creating && key === editor.selected.value"
        @edit="edit(key, $event)"
        @move="wordChange"
        @remove="wordChange({ remove: $event })"
        @open-logic="openWordLogic"
        @response="wordResponse"
        @guided="guidedAction"
      />
      <TableEditor
        :read-only="editingPaused || actionBusy"
        v-else-if="key === 'inventory' && !textTables.includes(key) && text(key) !== undefined"
        :kind="key"
        :unseen="unseenObjects"
        :location="documentLocation?.key === key ? documentLocation : undefined"
        :source="text(key)!"
        @edit="edit(key, $event)"
        @show="showObject"
      />
      <SoundPanel
        :read-only="editingPaused || actionBusy"
        v-else-if="key.startsWith('sound:') && native(key)"
        :document-key="key"
        :bytes="soundBytes(key)"
        :tempo="soundTempo(key)"
        :sounds="guidedSounds"
        :game-files="files"
        :profile-id="profile.id"
        :active="creating && key === editor.selected.value"
        @edit="(bytes, tempo) => editSound(key, bytes, tempo)"
        :import-file="musicDropTarget === key ? musicDrop : undefined"
        @imported="musicDrop = undefined"
        @add="addImportedSound"
        @open="openPart(`sound:${$event}`)"
      />
      <DocumentEditor
        :read-only="editingPaused || actionBusy || !sessionOpen"
        v-else-if="key === 'notes'"
        :document-key="key"
        :source="text(key) ?? ''"
        @edit="edit(key, $event)"
        @typing-end="endTyping"
      />
      <ReferencesTab
        v-else-if="key === 'uses'"
        :active="creating && key === editor.selected.value"
        :snapshot="workingSnapshot()"
        :profile-id="profile.id"
      />
      <GameStateTab
        v-else-if="key === 'state'"
        :active="creating && key === editor.selected.value"
        :snapshot="workingSnapshot()"
        :state="livePreview.state"
        :profile="profile"
        :read-only="editingPaused || actionBusy"
        :name-state="nameState"
      />
      <MessagesTab
        v-else-if="key === 'messages'"
        :container="container"
        :keys="snapshot?.keys ?? []"
      />
      <Suspense v-else-if="key === 'problems' || key.startsWith('debug:')">
        <DebugPanel
          v-if="key === 'problems' || debug"
          :debug="debug ?? undefined"
          :problems="diagnostics"
          :view="
            key === 'problems'
              ? 'problems'
              : (key.slice(6) as 'variables' | 'watch' | 'stack' | 'breakpoints')
          "
          @reveal="revealDebug"
          @problem="revealProblem"
        />
        <template #fallback><EditorLoading /></template>
      </Suspense>
      <LaunchEditor
        :read-only="editingPaused || actionBusy"
        v-else-if="key.startsWith('launches:')"
        :room="Number(key.slice(9))"
        :location="documentLocation?.key === key ? documentLocation : undefined"
        :room-name="roomName(Number(key.slice(9)))"
        :launches="roomLaunches(Number(key.slice(9)))"
        :selected-launch-id="roomSelectedLaunch(Number(key.slice(9)))"
        :bindings="typeof content('bindings') === 'string' ? String(content('bindings')) : ''"
        :live-preview="livePreview"
        :picture-bytes="roomPictureBytes(Number(key.slice(9)))"
        :profile="profile"
        :rooms="allRooms"
        :inventory="parsedInventory"
        @edit="(launches) => editRoomLaunches(Number(key.slice(9)), launches)"
        @select-launch="(launchId) => selectRoomLaunch(Number(key.slice(9)), launchId)"
        @close="editor.close(key)"
      />
      <DocumentEditor
        v-else-if="text(key) !== undefined"
        :document-key="key"
        :source="text(key)!"
        :read-only="editingPaused || actionBusy"
        :location="documentLocation?.key === key ? documentLocation : undefined"
        @edit="edit(key, $event)"
        @typing-end="endTyping"
      />
      <EditorLoading v-else-if="!sessionOpen" />
      <p v-else class="workspace-note">Open an authored part to edit it.</p>
      <p
        v-for="(preview, object) in key === editor.selected.value && key.startsWith('picture:')
          ? visiblePlacementPreviews
          : {}"
        :key="object"
        class="workspace-placement-preview"
        data-testid="placement-preview"
      >
        {{ preview }}
      </p>
    </div>
    <footer class="workspace-status" data-testid="workspace-status" aria-label="Status bar">
      <div id="workspace-status-left" class="workspace-status__left"></div>
      <button
        v-if="editor.problemCount.value"
        type="button"
        class="workspace-status__problems"
        data-testid="workspace-status-problems"
        @click="editor.open('problems')"
      >
        ⚠ {{ editor.problemCount.value }}
        {{ editor.problemCount.value === 1 ? "problem" : "problems" }}
      </button>
      <div class="workspace-status__right">{{ statusMeta }}</div>
    </footer>
  </section>
  <StudioKeySheet
    v-model:open="editor.keysOpen.value"
    :name="keySheet.name"
    :sections="keySheet.sections"
    :where="keySheet.where"
  />
  <WorkspaceHistoryDrawer
    v-if="creating"
    v-model:open="editor.history.value"
    :history-state="historyState"
    :editing-paused="editingPaused"
    :busy="editor.busy.value"
    :restore="restoreVersion"
    :name-version="nameVersion"
    :clear-version-name="clearVersionName"
  />
  <aside
    v-if="creating && musicDrop && !musicDropTarget"
    class="workspace-music-preview"
    aria-label="Music import"
  >
    <SoundImport
      :file="musicDrop"
      :profile-id="profile.id"
      @apply="(bytes, tempo) => addImportedSound(bytes, tempo)"
      @cancel="musicDrop = undefined"
    />
  </aside>
  <div
    v-if="creating && gameRoomMenu"
    class="game-room-menu__background"
    @click="gameRoomMenu = undefined"
    @contextmenu.prevent="gameRoomMenu = undefined"
  >
    <div
      class="game-room-menu"
      role="menu"
      aria-label="Room actions"
      data-testid="game-room-menu"
      :style="{ left: `${gameRoomMenu.x}px`, top: `${gameRoomMenu.y}px` }"
      @click.stop
    >
      <button
        v-for="(label, action) in ROOM_ACTION_LABELS"
        :key="action"
        type="button"
        role="menuitem"
        @click="pickRoomAction(action)"
      >
        {{ label }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.workspace-music-preview {
  position: absolute;
  right: var(--space-5);
  bottom: var(--space-5);
  width: min(440px, 90%);
  z-index: var(--z-popover);
}
.workspace-context:has(.workspace-debug-controls) {
  flex-wrap: wrap;
}
.workspace-context {
  position: relative;
  z-index: 1;
}
.workspace-game-bar__where {
  display: flex;
  /* Back sits beside the room name, clear of a drawer over the bar's far end. */
  flex: 0 1 auto;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.workspace-game-bar__room {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.game-room-menu__background {
  position: fixed;
  inset: 0;
  z-index: var(--z-popover);
}
.game-room-menu {
  position: fixed;
  display: grid;
  min-width: 180px;
  padding: var(--space-2);
  background: var(--surface-3);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  box-shadow: var(--shadow-pop);
}
.game-room-menu button {
  border: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  text-align: left;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.game-room-menu button:hover,
.game-room-menu button:focus-visible {
  background: var(--action-soft);
}
</style>
