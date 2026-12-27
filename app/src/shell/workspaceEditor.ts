/** Presentation shared by the Create host, top bar and keyboard adapter. */
import { buildZip } from "../archive/zip.ts";
import {
  computed,
  inject,
  markRaw,
  provide,
  ref,
  shallowReactive,
  shallowRef,
  watch,
  type Component,
  type InjectionKey,
  type Ref,
} from "vue";
import type { ProjectContent } from "../../../src/authoring/projectContent.ts";
import type { ResourceRevision } from "../../../src/gameIdentity.ts";
import type { EngineApi } from "../engine/engineContext.ts";
import type { ChooserItem } from "./commands/chooserItems.ts";
import type { LessonSession } from "../lessons/lessonCheck.ts";
import type { ReplyFormatter } from "../agent/workspaceAgent.ts";
import type { IconName } from "../ui/icons.ts";
import type { BindingInfo } from "../../../src/logic/projectNames.ts";
import type { Launch } from "../../../src/authoring/launches.ts";
import type { AgentTarget } from "../agent/agentNavigation.ts";

/** The dock a Create panel sits in. */
export type DockSide = "left" | "right";

export type WorkspaceOpenIntent = "open" | "select-tab" | "quick-open";

interface StudioFocusRequest {
  readonly key: string;
  readonly intent: Exclude<WorkspaceOpenIntent, "select-tab">;
}

/** A dock panel: one tab in the left or right dock. */
export interface CreatePanel {
  /** Stable id; the tab's test id is `dock-tab-<id>`. */
  readonly id: string;
  readonly dock: DockSide;
  readonly title: string;
  readonly icon?: IconName | undefined;
  /** Tabs sort by order, then registration. */
  readonly order?: number | undefined;
  /** The panel body. Without one the dock shows an empty placeholder. */
  readonly component?: Component | undefined;
}

/** A staged character-sheet candidate opened in the VIEW editor to repair before keeping. */
interface StagedViewRequest {
  /** The reference art the candidate was staged from. */
  readonly reference: string;
  readonly bytes: Uint8Array;
  /** The booted game's resource revision the bytes were read at. */
  readonly baseRevision: ResourceRevision;
}

/**
 * What a studio tab carries from whoever opened it: the Help guide lesson it
 * came from, the room that frames a picture, or a staged changes.
 * Everything else the workspace reads live from the project.
 */
export interface StudioRequest {
  /** The tab key: `picture:N` or `view:N`. */
  readonly key: string;
  /** The room framing a picture: its Walk view and the room Update plays. */
  readonly room?: number | undefined;
  /** The Help guide lesson the editor opened from: its card and challenge. */
  readonly lesson?: LessonSession | undefined;
  readonly staged?: StagedViewRequest | undefined;
}

/** One group in the shared shortcut sheet (structural twin of KeySection). */
interface KeySheetSection {
  readonly title: string;
  readonly rows: readonly { keys: readonly string[]; does: string }[];
}
/** An editor's contribution to the shared shortcut sheet. */
export interface KeySheet {
  readonly name: string;
  readonly sections: readonly KeySheetSection[];
  /** Where the keys work, when the default line about the canvas does not fit. */
  readonly where?: string;
}
/** One rare action in the frame's ⋯ menu (Share a clip, Export…). */
export interface WorkspaceFrameAction {
  readonly id: string;
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly title?: string | undefined;
  readonly testId?: string | undefined;
  readonly run: () => void;
}

export const tabsStorageKey = (project: string): string => `monotio_agi.workspaceTabs.${project}`;

/** The parts a game had open: in this page, or else the latest list of any page. */
export function readSavedTabs(project: string): { tabs?: string[]; selected?: string } | null {
  const key = tabsStorageKey(project);
  try {
    return JSON.parse(sessionStorage.getItem(key) ?? localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

export function createWorkspaceEditor(engine: EngineApi) {
  const debugCommand =
    shallowRef<
      (action: "start" | "stop" | "breakpoint" | "over" | "into" | "out") => Promise<void>
    >();
  const debugging = ref(false);
  const debugStatus = ref("");
  const breakpointsDisabled = ref(false);
  const disableBreakpoints = shallowRef<(disabled: boolean) => Promise<void>>();
  const flush = shallowRef<() => Promise<void>>();
  const discard = shallowRef<() => Promise<void>>();
  const retry = shallowRef<() => Promise<void>>();
  /** Missing until Create has a game to update. */
  const update = shallowRef<(restartRoom?: boolean, launch?: "beginning") => Promise<void>>();
  /** The missing-room notice starts once without changing the room's saved launch. */
  async function startFromBeginning(): Promise<void> {
    await update.value?.(true, "beginning");
  }
  const discardDrafts = shallowRef<(sure?: boolean) => Promise<void>>();
  /** Undo could not bring the edits back, so Discard changes waits for the creator's yes. */
  const discardAsked = ref(false);
  const changeCount = ref(0);
  const problemCount = ref(0);
  const updatedParts = ref(0);
  const updateResult = ref("");
  const actionRoom = ref<number>();
  const actionRoomName = ref("");
  const actionBeginning = ref(false);
  const launchChoices = shallowRef<readonly Launch[]>([]);
  const selectedLaunch = ref("carry");
  const selectLaunch = shallowRef<(id: string) => Promise<void>>();
  /** Create's own visit: the hero enters a room carrying the game's state, with Back. */
  const showRoom = shallowRef<(room: number) => Promise<void>>();
  const openLaunchEditor = shallowRef<(mode: "new" | "edit", room: number) => void>();
  function requestLaunchEditor(mode: "new" | "edit"): void {
    const room = actionRoom.value;
    if (room === undefined) return;
    if (openLaunchEditor.value) openLaunchEditor.value(mode, room);
    else error.value = "The Launch editor is still opening. Try again.";
  }
  const phonePlaytest = ref(false);
  const studioRequests = shallowRef<Readonly<Record<string, StudioRequest>>>({});
  const panels = shallowReactive(new Map<string, CreatePanel>());
  /** Add (or replace, by id) a dock panel. Returns the unregister function. */
  function registerPanel(panel: CreatePanel): () => void {
    const entry: CreatePanel = panel.component
      ? { ...panel, component: markRaw(panel.component) }
      : panel;
    panels.set(panel.id, entry);
    return () => {
      if (panels.get(panel.id) === entry) panels.delete(panel.id);
    };
  }
  // The shell's docks: the world map left, the agent right.
  registerPanel({ id: "world", dock: "left", title: "World", icon: "map", order: 0 });
  registerPanel({ id: "agent", dock: "right", title: "Agent", icon: "sparkles", order: 0 });
  /** The dock a panel id sits in, when it is registered. */
  function panelDock(id: string): DockSide | undefined {
    return panels.get(id)?.dock;
  }

  const selected = ref<string>();
  const studioFocusRequest = shallowRef<StudioFocusRequest>();
  watch(
    studioFocusRequest,
    (request, _, onCleanup) => {
      const doc = globalThis.document;
      if (!request || !doc?.addEventListener) return;
      const cancel = () => {
        studioFocusRequest.value = undefined;
      };
      const onFocus = (event: FocusEvent) => {
        if (event.target !== doc.body) cancel();
      };
      // The next interaction takes precedence even if focus stays where it is.
      const interactions = ["input", "keydown", "pointerdown"] as const;
      doc.addEventListener("focusin", onFocus, true);
      for (const type of interactions) doc.addEventListener(type, cancel, true);
      onCleanup(() => {
        doc.removeEventListener("focusin", onFocus, true);
        for (const type of interactions) doc.removeEventListener(type, cancel, true);
      });
    },
    { flush: "sync" },
  );
  /** The one shortcut sheet: open flag and per-tab section providers. */
  const keysOpen = ref(false);
  const keySheets = shallowRef<Record<string, () => KeySheet | undefined>>({});
  /** Register an editor's key-sheet provider under its tab key; returns unregister. */
  function registerKeySheet(tabKey: string, provider: () => KeySheet | undefined): () => void {
    keySheets.value = { ...keySheets.value, [tabKey]: provider };
    return () => {
      const next = { ...keySheets.value };
      delete next[tabKey];
      keySheets.value = next;
    };
  }
  /** The shared status bar's quiet size note per tab (e.g. "2.1 KB · 214 commands"). */
  const statusMeta = shallowRef<Record<string, () => string>>({});
  function registerStatusMeta(tabKey: string, provider: () => string): () => void {
    statusMeta.value = { ...statusMeta.value, [tabKey]: provider };
    return () => {
      const next = { ...statusMeta.value };
      delete next[tabKey];
      statusMeta.value = next;
    };
  }
  /** Rare frame actions an editor contributes under its tab key (the ⋯ menu). */
  const frameActions = shallowRef<Record<string, () => readonly WorkspaceFrameAction[]>>({});
  function registerFrameActions(
    tabKey: string,
    actions: () => readonly WorkspaceFrameAction[],
  ): () => void {
    frameActions.value = { ...frameActions.value, [tabKey]: actions };
    return () => {
      const next = { ...frameActions.value };
      delete next[tabKey];
      frameActions.value = next;
    };
  }
  const stateLocation = shallowRef<{ kind: string; num: number; name: string; serial: number }>();
  const references = shallowRef<BindingInfo>();
  let revealSerial = 0;
  /** One reference destination for state names and one for other operands. */
  function findReferences(info: BindingInfo): void {
    partsOpen.value = false;
    if (info.kind === "flag" || info.kind === "variable") {
      stateLocation.value = {
        kind: info.kind,
        num: info.num,
        name: info.name,
        serial: ++revealSerial,
      };
      open("state");
    } else {
      references.value = info;
      open("uses");
    }
  }
  function revealUse(use: BindingInfo["uses"][number]): void {
    openLine(use.key, use.range.start.line + 1);
  }
  function openLine(key: string, line: number): void {
    open(key);
    nameLocation.value = { key, line, serial: ++revealSerial };
  }
  /** The line of its LOGIC where the game stopped on an error, once it has been worked out. */
  const stoppedLine = ref<number>();
  const nameLocation = shallowRef<{ key: string; line: number; serial: number }>();
  const agentPrefill = shallowRef<{
    text: string;
    context?: string;
    readOnly: boolean;
    formatReply?: ReplyFormatter;
  } | null>(null);
  const returnFromAgent = shallowRef<() => void>();
  const agentContext = shallowRef<{ label: string; text: string } | null>(null);
  const agentTarget = shallowRef<AgentTarget>();
  async function openAgentTarget(target: AgentTarget): Promise<void> {
    const session = engine.getProjectSession();
    const game = engine.getBootedGame();
    const { resolveAgentTarget } = await import("../agent/agentNavigation.ts");
    if (engine.getProjectSession() !== session || engine.getBootedGame() !== game)
      throw new Error("The game changed. Reopen the result to navigate.");
    const projectId = game?.projectId;
    if (!session || !projectId) throw new Error("Open the game before opening this result.");
    const resolved = resolveAgentTarget(target, {
      projectId,
      documentId: session.capture().snapshot.documentId,
    });
    if (resolved.kind === "earlier")
      throw new Error(
        "This result shows an earlier version. Choose Open current resource to edit the current game.",
      );
    agentTarget.value = target;
    if (target.line === undefined) open(target.resource);
    else openLine(target.resource, target.line);
  }
  const agentContexts: Record<string, { label: string; text: string } | null> = {};
  function setAgentContext(key: string, context: { label: string; text: string } | null): void {
    agentContexts[key] = context;
    if (selected.value === key) agentContext.value = context;
  }
  const tabs = ref<string[]>([]);
  const pendingAdmission = ref(false);
  const retained = ref<string[]>([]);
  const focus = ref(false);
  /** The creator's last choice of Focus for a PICTURE, while the game is open. */
  let pictureFocus = false;
  const partsOpen = ref(false);
  const partsScroll = ref(0);
  const history = ref(false);
  const openGameDetails = shallowRef<() => void>();
  /**
   * The context row's slot for the open editor's own context (the picture's drawing place). The
   * row unmounts while an editor without context is selected, so editors teleport to this live
   * element, never to a selector resolved once: a stale or missing target would strand or break
   * the teleported content.
   */
  const contextTarget = shallowRef<HTMLElement | null>(null);
  const parts = shallowRef<readonly ChooserItem[]>([]);
  const workspaceSave = ref("Saved");
  const save = computed({
    get(): string {
      const project = engine.projectSave?.value;
      if (project && project.state !== "saved")
        return project.state === "pending" || project.state === "saving"
          ? "Saving…"
          : project.message;
      return workspaceSave.value;
    },
    set(value: string) {
      workspaceSave.value = value;
    },
  });
  const workspaceReadOnly = ref(false);
  const readOnly = computed({
    get: () =>
      workspaceReadOnly.value ||
      engine.state?.otherTab === true ||
      engine.projectSave?.value.state === "conflict",
    set(value: boolean) {
      workspaceReadOnly.value = value;
    },
  });
  const pendingChanges = engine.workspacePending ?? ref(false);
  const unsavedEdits = shallowRef<() => Readonly<Record<string, ProjectContent>>>();
  const canUndo = ref(false);
  const canRedo = ref(false);
  const busy = ref(false);
  /** While busy: a press of Undo or Redo now waits for the running Update, then runs. */
  const stepsWait = ref(false);
  const historyStep = shallowRef<(direction: "undo" | "redo") => Promise<void>>();
  const error = ref("");
  const exitRefusal = ref(false);
  const verticalSplit = ref(50);
  const chosenVerticalSplit = ref(false);
  const horizontalSplit = ref(38);
  const wide = typeof window !== "undefined" && window.innerWidth >= 1200;
  /** A tablet held sideways, where the editor stands beside the game as on a laptop. */
  const tablet =
    typeof window === "undefined"
      ? undefined
      : window.matchMedia?.("(pointer: coarse) and (orientation: landscape)");
  const sideways = ref(tablet?.matches ?? false);
  tablet?.addEventListener("change", (event) => (sideways.value = event.matches));
  const chosenAxis = ref<"horizontal" | "vertical">();
  const splitAxis = computed(
    () => chosenAxis.value ?? (wide || sideways.value ? "horizontal" : "vertical"),
  );
  try {
    const storedAxis = localStorage.getItem("monotio_agi.workspaceSplitAxis");
    if (storedAxis === "horizontal" || storedAxis === "vertical") chosenAxis.value = storedAxis;
  } catch {
    /* Keep the default arrangement. */
  }
  /** Whether the window matches a media query, kept up to date. */
  function matching(media: string): Ref<boolean> {
    const query = typeof window === "undefined" ? undefined : window.matchMedia?.(media);
    const matches = ref(query?.matches ?? false);
    query?.addEventListener("change", (event) => (matches.value = event.matches));
    return matches;
  }
  const phoneUpright = matching("(max-width: 600px)");
  /** A phone, upright or held sideways, shows the editor or the game, one at a time. The width
      keeps a tablet out whose keyboard shortens its window. workspace.css has the same query. */
  const phoneFrame = matching("(max-width: 600px), ((max-width: 959px) and (max-height: 440px))");
  /** Too narrow for Side by side: the frame stacks instead of squeezing. */
  const narrowFrame = matching("(max-width: 1023px)");
  /** The arrangement the frame actually shows. */
  const stackedLayout = computed(
    () => phoneFrame.value || narrowFrame.value || splitAxis.value === "vertical",
  );
  /** A part is open beside the game: the parts list stands under the game, not beside it. */
  const besideGame = computed(
    () => selected.value !== undefined && !focus.value && !stackedLayout.value,
  );
  function setSplitAxis(axis: "horizontal" | "vertical"): void {
    chosenAxis.value = axis;
    try {
      localStorage.setItem("monotio_agi.workspaceSplitAxis", axis);
    } catch {
      /* Remember for this page. */
    }
  }
  try {
    const legacySplit = localStorage.getItem("monotio_agi.workspaceSplit");
    if (legacySplit !== null) {
      const legacyAxis =
        localStorage.getItem("monotio_agi.workspaceSplitAxis") === "horizontal"
          ? "horizontal"
          : "vertical";
      const targetKey = `monotio_agi.workspaceSplit.${legacyAxis}`;
      if (localStorage.getItem(targetKey) === null) localStorage.setItem(targetKey, legacySplit);
      localStorage.removeItem?.("monotio_agi.workspaceSplit");
    }
    const storedVertical = Number(localStorage.getItem("monotio_agi.workspaceSplit.vertical"));
    if (storedVertical >= 25 && storedVertical <= 75) {
      verticalSplit.value = storedVertical;
      chosenVerticalSplit.value = true;
    }
    const storedHorizontal = Number(localStorage.getItem("monotio_agi.workspaceSplit.horizontal"));
    if (storedHorizontal >= 25 && storedHorizontal <= 75) {
      horizontalSplit.value = storedHorizontal;
    }
  } catch {
    /* Use the default splits. */
  }
  const split = computed(() => (stackedLayout.value ? verticalSplit.value : horizontalSplit.value));
  const effectiveSplit = computed(() => {
    if (stackedLayout.value) {
      if (chosenVerticalSplit.value) return verticalSplit.value;
      return kind.value === "view"
        ? Math.min(verticalSplit.value, 30)
        : kind.value === "sound"
          ? Math.max(verticalSplit.value, 60)
          : verticalSplit.value;
    }
    return horizontalSplit.value;
  });
  const kind = computed(() => selected.value?.split(":")[0] ?? "");
  /** Show a part in the workspace; tabs stay until the person closes them. */
  function open(key: string, intent: WorkspaceOpenIntent = "open"): void {
    const selectionChanged = selected.value !== key;
    phonePlaytest.value = false;
    // Focus is a moment, not a setting: opening another part returns to the full layout. Drawing
    // takes the room Focus gives, so a PICTURE opens as the creator last chose for one.
    if (selectionChanged) focus.value = pictureFocus && key.startsWith("picture:");
    studioFocusRequest.value =
      intent !== "select-tab" &&
      (selectionChanged || intent === "quick-open") &&
      /^(picture|view):/.test(key)
        ? { key, intent }
        : undefined;
    selected.value = key;
    agentContext.value = agentContexts[key] ?? null;
    if (!tabs.value.includes(key)) tabs.value.push(key);
    if (!retained.value.includes(key)) retained.value.push(key);
  }

  function studioFocusFor(key: string): StudioFocusRequest | undefined {
    const request = studioFocusRequest.value;
    if (request?.key === key && selected.value === key) return request;
  }

  /** The selected studio can take its focus request once it renders. */
  function takeStudioFocus(request: StudioFocusRequest): boolean {
    if (studioFocusFor(request.key) !== request) return false;
    studioFocusRequest.value = undefined;
    return true;
  }

  function close(key: string): void {
    if (studioFocusRequest.value?.key === key) studioFocusRequest.value = undefined;
    const index = tabs.value.indexOf(key);
    tabs.value = tabs.value.filter((tab) => tab !== key);
    if (selected.value === key)
      selected.value = tabs.value[Math.min(index, tabs.value.length - 1)] ?? undefined;
    if (selected.value === undefined) focus.value = false;
  }
  function toggleFocus(): void {
    if (selected.value === undefined) return;
    focus.value = !focus.value;
    if (kind.value === "picture") pictureFocus = focus.value;
    if (focus.value) history.value = false;
  }
  function resize(value: number): void {
    const clamped = Math.min(75, Math.max(25, value));
    if (stackedLayout.value) {
      chosenVerticalSplit.value = true;
      verticalSplit.value = clamped;
      try {
        localStorage.setItem("monotio_agi.workspaceSplit.vertical", String(clamped));
      } catch {
        /* Remember for this page. */
      }
    } else {
      horizontalSplit.value = clamped;
      try {
        localStorage.setItem("monotio_agi.workspaceSplit.horizontal", String(clamped));
      } catch {
        /* Remember for this page. */
      }
    }
  }
  async function step(direction: "undo" | "redo"): Promise<void> {
    await historyStep.value?.(direction);
  }
  let downloadFailure = "";
  async function downloadUnsavedEdits(): Promise<void> {
    // A notice about something else stays: it may hold the reason for this download.
    if (downloadFailure && error.value === downloadFailure) error.value = "";
    downloadFailure = "";
    try {
      const session = engine.getProjectSession?.();
      const buffers =
        unsavedEdits.value?.() ??
        (session && session.saveStatus().state !== "saved"
          ? session.model.capture().documents()
          : {});
      const files = Object.entries(buffers).map(([key, content]) => ({
        name: `unsaved-edits/${key.replace(":", "-")}.${typeof content === "string" ? "txt" : "bin"}`,
        data: typeof content === "string" ? new TextEncoder().encode(content) : content.slice(),
      }));
      const url = URL.createObjectURL(new Blob([buildZip(files)], { type: "application/zip" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "agi-unsaved-edits.zip";
      link.click();
      URL.revokeObjectURL(url);
    } catch (cause) {
      const message = (cause instanceof Error ? cause.message : String(cause)).replace(/[.]+$/, "");
      downloadFailure =
        error.value = `Could not download unsaved edits: ${message}. Try Download unsaved edits again.`;
    }
  }
  function reset(): void {
    changeCount.value = problemCount.value = updatedParts.value = 0;
    updateResult.value = "";
    discardAsked.value = false;
    actionRoom.value = undefined;
    actionRoomName.value = "";
    actionBeginning.value = false;
    launchChoices.value = [];
    selectedLaunch.value = "carry";
    nameLocation.value = undefined;
    stateLocation.value = undefined;
    references.value = undefined;
    studioRequests.value = {};
    studioFocusRequest.value = undefined;
    selected.value = undefined;
    phonePlaytest.value = false;
    agentContext.value = null;
    agentTarget.value = undefined;
    agentPrefill.value = null;
    for (const key of Object.keys(agentContexts)) delete agentContexts[key];
    tabs.value = [];
    pendingAdmission.value = false;
    retained.value = [];
    focus.value = pictureFocus = false;
    partsOpen.value = false;
    partsScroll.value = 0;
    keysOpen.value = false;
    keySheets.value = {};
    statusMeta.value = {};
    frameActions.value = {};
    history.value = false;
    openGameDetails.value = undefined;
    parts.value = [];
  }
  return {
    studioRequests,
    registerPanel,
    panelDock,
    debugCommand,
    debugging,
    debugStatus,
    breakpointsDisabled,
    disableBreakpoints,
    flush,
    discard,
    retry,
    update,
    discardDrafts,
    discardAsked,
    changeCount,
    problemCount,
    updatedParts,
    updateResult,
    actionRoom,
    actionRoomName,
    actionBeginning,
    startFromBeginning,
    launchChoices,
    selectedLaunch,
    selectLaunch,
    showRoom,
    openLaunchEditor,
    requestLaunchEditor,
    phonePlaytest,
    selected,
    nameLocation,
    openLine,
    stoppedLine,
    stateLocation,
    references,
    findReferences,
    revealUse,
    agentContext,
    agentTarget,
    openAgentTarget,
    agentPrefill,
    returnFromAgent,
    setAgentContext,
    tabs,
    pendingAdmission,
    effectiveSplit,
    retained,
    focus,
    partsOpen,
    partsScroll,
    keysOpen,
    keySheets,
    registerKeySheet,
    statusMeta,
    registerStatusMeta,
    frameActions,
    registerFrameActions,
    stackedLayout,
    besideGame,
    narrowFrame,
    phoneFrame,
    phoneUpright,
    history,
    openGameDetails,
    contextTarget,
    parts,
    save,
    readOnly,
    pendingChanges,
    unsavedEdits,
    downloadUnsavedEdits,
    canUndo,
    canRedo,
    busy,
    stepsWait,
    historyStep,
    error,
    exitRefusal,
    split,
    splitAxis,
    setSplitAxis,
    kind,
    open,
    studioFocusFor,
    takeStudioFocus,
    close,
    toggleFocus,
    resize,
    step,
    reset,
  };
}
const key: InjectionKey<ReturnType<typeof createWorkspaceEditor>> = Symbol("workspace-editor");
export function provideWorkspaceEditor(editor: ReturnType<typeof createWorkspaceEditor>): void {
  provide(key, editor);
}
export function useWorkspaceEditor() {
  const editor = inject(key);
  if (!editor) throw new Error("The workspace editor is unavailable.");
  return editor;
}
