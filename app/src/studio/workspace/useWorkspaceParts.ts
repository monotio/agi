/** Parts navigation, room grouping and resource authoring workflows for Create. */
import { numberedLabel, documentLabel } from "../../../../src/logic/numberedLabels.ts";
import { projectLabelContext, pictureRoomTitle } from "../../shell/projectLabelContext.ts";
import type { AuthoringState } from "../../../../src/authoring/authoringState.ts";
import { gameRoomMenu } from "../../play/roomActionMenu.ts";
import type { PlacementLine } from "../../../../src/authoring/roomPlacements.ts";
import { namesItem } from "../../../../src/authoring/guidedProject.ts";
import { lineOf } from "../../../../src/authoring/guidedSource.ts";
import { computed, onScopeDispose, onWatcherCleanup, ref, shallowRef, watch } from "vue";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import { diffProjectDocuments } from "../../../../src/authoring/projectContent.ts";
import type { ProjectChange, ProjectContent } from "../../../../src/authoring/projectContent.ts";
import type { ProjectEditDiagnostic } from "../../../../src/authoring/projectEdit.ts";
import { preparePartDraftRemoval } from "../../project/projectPartDrafts.ts";
import { changeEnd } from "../../project/projectTextMerge.ts";
import { createWorkspaceResourceUses } from "./workspaceResourceUses.ts";
import { occupiedProjectNumbers } from "../../../../src/authoring/projectRenumber.ts";
import type { ProjectSnapshot } from "../../../../src/authoring/projectModel.ts";
import type { ProjectSession } from "../../project/projectSession.ts";
import { workspaceParts, workspaceOpenParts } from "../host/workspaceParts.ts";
import { roomPictureUse } from "../../../../src/agent/roomPictures.ts";
import { useNodeThumbs } from "../../world/nodeThumbs.ts";
import type { ScannedResources } from "../../world/useRoomMap.ts";
import { parseWordsTok } from "../../../../src/logic/words.ts";
import { roomPictureNumber } from "../../shell/roomPictures.ts";
import type { RoomActionKind } from "./guidedActions.ts";
import { prepareWorkspaceAction, type WorkspaceAction } from "./workspaceGuided.ts";
import { nextWordGroup } from "./wordGroups.ts";
import {
  prepareStateBinding,
  type StateBindingError,
  type StateBindingInput,
} from "./stateBindings.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import type { EngineApi } from "../../engine/engineContext.ts";
import type { createWorkspaceEditor, WorkspaceOpenIntent } from "../../shell/workspaceEditor.ts";
import type { CreateWorkspace } from "../../shell/useCreateWorkspace.ts";
import type { useWorkspaceSession } from "./useWorkspaceSession.ts";

/** Where a step changed a text, and whether the keyboard follows: only when it was in a text. */
export interface StepPlace {
  readonly offset: number;
  readonly focus: boolean;
}
/** Parts with an editor, in the order in which a step of several parts picks the one to open. */
const STEP_KINDS = ["logic", "picture", "view", "sound", "words", "inventory", "notes"];

export function useWorkspaceParts(input: {
  creating: () => boolean;
  engine: EngineApi;
  editor: ReturnType<typeof createWorkspaceEditor>;
  workspace: CreateWorkspace;
  project: ReturnType<typeof useWorkspaceSession>;
  profile: () => AgiProfile;
  breakpointCount?: () => number;
}) {
  const { engine, editor, workspace, project } = input;
  const profile = computed(input.profile);
  const session = project.session;
  const {
    snapshot,
    optimistic,
    draftMembership,
    deletedParts,
    groupMetadata,
    pendingLaunches,
    sessionOpen,
    editingPaused,
    actionBusy,
    content,
    native,
    text,
    soundBytes,
    edit,
    editSound,
    refresh,
    draftChanged,
    flushWriteBuffers,
    getConnection,
    ownsConnection,
    beginAction,
    workingSnapshot,
    revision,
    madeRoomArt,
    buildErrorLocation,
  } = project;
  const deleteRoomTests = ref(true);
  const partRemovalReview = shallowRef<{
    owner: ProjectSession;
    snapshot: ProjectSnapshot;
    key: string;
    room?: number;
    plan: ReturnType<typeof preparePartDraftRemoval>;
  }>();
  watch(
    project.session,
    () => {
      partRemovalReview.value = undefined;
    },
    { flush: "sync" },
  );
  const roomHint = shallowRef<{ key: string; room: number }>();
  function openPart(key: string, room?: number, intent?: WorkspaceOpenIntent): void {
    roomHint.value = room === undefined ? undefined : { key, room };
    if ((key === "words" || key === "inventory") && text(key) === undefined) edit(key, "[]\n");
    editor.open(key, intent);
    if (editor.phoneFrame.value) editor.partsOpen.value = false;
  }
  /** Stage a new state name against the current project's complete working bindings. */
  async function nameState(input: StateBindingInput): Promise<StateBindingError | undefined> {
    const active = getConnection();
    const unavailable = { field: "name", message: "Open the game to add a name." } as const;
    if (!active) return unavailable;
    const { owner } = active;
    try {
      await owner.drafts().ready;
      if (!ownsConnection(active)) return unavailable;
      if (editingPaused.value || actionBusy.value)
        return { field: "name", message: "Editing is paused. Try again when editing resumes." };
      const prepared = prepareStateBinding(
        owner.workingSnapshot().read("bindings")?.content,
        input,
      );
      if ("error" in prepared) return prepared.error;
      edit("bindings", prepared.content);
      openPart("state");
    } catch (cause) {
      if (!ownsConnection(active)) return unavailable;
      return { field: "name", message: cause instanceof Error ? cause.message : String(cause) };
    }
  }
  /** The Parts room row names the room in place; the world keeps everything else. */
  function renameRoom(room: number, title: string): void {
    // Once a new room has its name, a phone shows its picture, as after opening a part. The tap
    // that ends the naming may be on another part, so it lands before the list goes.
    if (renamingRoom.value !== undefined && editor.phoneFrame.value)
      setTimeout(() => (editor.partsOpen.value = false));
    renamingRoom.value = undefined;
    project.renameRoom(room, title);
  }

  /** The room whose name is being edited in place in Parts (a fresh add starts there). */
  const renamingRoom = ref<number>();
  /** Each page restores its own tabs; a fresh page inherits the latest list. */
  let tabsProject = "";
  let savedTabs = "";
  watch(
    [() => engine.state.phase, () => input.creating(), () => engine.state.patchTick],
    ([, creating]) => {
      const project = engine.currentGame()?.projectId;
      if (!creating || !project) return;
      const storageKey = `monotio_agi.workspaceTabs.${project}`;
      if (tabsProject === storageKey) return;
      tabsProject = storageKey;
      const rename = localStorage.getItem(`monotio_agi.workspaceRename.${project}`);
      if (rename !== null) {
        localStorage.removeItem(`monotio_agi.workspaceRename.${project}`);
        const room = Number(rename);
        if (Number.isInteger(room) && room > 0 && room <= 255) {
          renamingRoom.value = room;
          editor.partsOpen.value = true;
        }
      }
      if (editor.tabs.value.length) {
        try {
          savedTabs = JSON.stringify({ tabs: editor.tabs.value, selected: editor.selected.value });
          sessionStorage.setItem(storageKey, savedTabs);
          localStorage.setItem(storageKey, savedTabs);
        } catch {
          /* Keep this page's tabs in memory. */
        }
        return;
      }
      try {
        const saved = JSON.parse(
          sessionStorage.getItem(storageKey) ?? localStorage.getItem(storageKey) ?? "null",
        ) as {
          tabs?: string[];
          selected?: string;
        } | null;
        for (const key of saved?.tabs ?? [])
          if (!editor.tabs.value.includes(key)) editor.tabs.value.push(key);
        for (const key of editor.tabs.value)
          if (!editor.retained.value.includes(key)) editor.retained.value.push(key);
        if (saved?.selected && editor.tabs.value.includes(saved.selected))
          editor.selected.value = saved.selected;
        savedTabs = JSON.stringify({ tabs: editor.tabs.value, selected: editor.selected.value });
        sessionStorage.setItem(storageKey, savedTabs);
      } catch {
        /* Open empty. */
      }
    },
    { immediate: true },
  );
  watch(
    () => [editor.tabs.value.join("\u0000"), editor.selected.value],
    () => {
      if (!input.creating() || !tabsProject) return;
      try {
        const saved = JSON.stringify({ tabs: editor.tabs.value, selected: editor.selected.value });
        if (saved === savedTabs) return;
        sessionStorage.setItem(tabsProject, saved);
        localStorage.setItem(tabsProject, saved);
        savedTabs = saved;
      } catch {
        /* Keep this session's tabs only. */
      }
    },
  );

  const musicDrop = shallowRef<File>();
  const musicDropTarget = ref<string>();
  function musicDrag(event: DragEvent): void {
    if (
      input.creating() &&
      (event.target as HTMLElement).closest?.(".play-area") &&
      event.dataTransfer?.types.includes("Files")
    )
      event.preventDefault();
  }
  function dropMusic(event: DragEvent): void {
    if (!input.creating() || !(event.target as HTMLElement).closest?.(".play-area")) return;
    const file = event.dataTransfer?.files[0];
    if (!file || !/\.(mid|midi|vgm)$/i.test(file.name)) return;
    event.preventDefault();
    event.stopPropagation();
    musicDropTarget.value = editor.selected.value?.startsWith("sound:")
      ? editor.selected.value
      : undefined;
    musicDrop.value = file;
  }
  function addImportedSound(bytes: Uint8Array, tempo: number): void {
    const used = occupiedProjectNumbers(
      session.value!.workingSnapshot().documents(),
      "sound",
      profile.value,
    );
    let number = 1;
    while (used.has(number) && number < 256) number++;
    if (number > 255) {
      editor.error.value = "SOUND resources are full. Replace an existing SOUND.";
      return;
    }
    const key = `sound:${number}`;
    editSound(key, bytes, tempo);
    openPart(key);
    musicDrop.value = undefined;
  }
  window.addEventListener("dragover", musicDrag, true);
  window.addEventListener("drop", dropMusic, true);

  const resourceUses = createWorkspaceResourceUses();
  /**
   * Each commit starts a fresh room analysis that answers a moment later. Until
   * its final answer, ROOMS keep the project's last final answer, so rows only
   * the analysis finds (a picture chosen through a variable, a called LOGIC) do
   * not vanish and return under the pointer.
   */
  const roomScan = computed<{ scan: ScannedResources; final: boolean; owner: unknown }>(
    (previous) => {
      const scan = engine.roomMap.resources.value;
      const status = engine.roomMap.analysisStatus.value;
      const owner = engine.getProjectSession();
      const final = status !== "pending" && status !== "literal";
      if (final || !previous?.final || previous.owner !== owner) return { scan, final, owner };
      return {
        scan: { ...scan, scans: previous.scan.scans, shared: previous.scan.shared },
        final: true,
        owner,
      };
    },
  );
  /** The game is let go when its last breakpoint goes; the open part keeps its row. */
  const debugPartOpen = computed(() => editor.selected.value?.startsWith("debug:") ?? false);
  const groups = computed(() => {
    const keys = [...new Set([...(snapshot.value?.keys ?? []), ...draftMembership.value])].filter(
      (key) => !deletedParts.value.includes(key),
    );
    const scan = roomScan.value.scan;
    const admitted = snapshot.value?.lastAdmissibleBuild?.documents() ?? {};
    let plan: Record<string, { title?: string }> = {};
    try {
      const world = groupMetadata.value.world ?? snapshot.value?.read("world")?.content;
      if (typeof world === "string") plan = (JSON.parse(world) as { rooms: typeof plan }).rooms;
    } catch {
      /* Native room relationships remain available. */
    }
    const roomIds = new Set([
      ...engine.roomMap.graph.value.nodes.map((node) => node.room),
      ...[...scan.scans]
        .filter(([room, logic]) => !scan.shared.has(room) && logic.roomEvidence)
        .map(([room]) => room),
      ...[...scan.scans.values()].flatMap((logic) => logic.targets.map((target) => target.to)),
      ...Object.keys(plan).map(Number),
    ]);
    for (const key of draftMembership.value) {
      if (key.startsWith("logic:")) {
        const room = Number(key.slice(6));
        if (room > 0 && room <= 255 && !scan.shared.has(room)) roomIds.add(room);
      }
    }
    const rooms = [...roomIds]
      .filter((room) => room > 0 && room <= 255)
      .map((room) => {
        const node = engine.roomMap.graph.value.nodes.find((node) => node.room === room);
        const draftLogic = optimistic.value[`logic:${room}`];
        const draftText =
          typeof draftLogic === "string"
            ? draftLogic
            : draftLogic instanceof Uint8Array
              ? new TextDecoder().decode(draftLogic)
              : undefined;
        const bound = groupMetadata.value.bindings ?? snapshot.value?.read("bindings")?.content;
        const boundText =
          typeof bound === "string"
            ? bound
            : bound instanceof Uint8Array
              ? new TextDecoder().decode(bound)
              : undefined;
        const draftPicture =
          draftText !== undefined ? roomPictureNumber(draftText, boundText) : null;
        const pictures =
          draftPicture !== null
            ? [draftPicture]
            : roomPictureUse(room, {
                scans: scan.scans,
                shared: scan.shared,
                pictures: scan.picture,
              })
                .pictures.filter((use) => use.exists)
                .map((use) => use.picture);
        const logic = admitted[`logic:${room}`];
        if (pictures.length === 0 && typeof logic === "string") {
          const picture = roomPictureNumber(logic, boundText);
          if (picture !== null) pictures.push(picture);
        }
        const art =
          pictures[0] === undefined
            ? undefined
            : (optimistic.value[`picture:${pictures[0]}`] ??
              snapshot.value?.read(`picture:${pictures[0]}`)?.content);
        const artText =
          typeof art === "string"
            ? art
            : art instanceof Uint8Array
              ? new TextDecoder().decode(art)
              : undefined;
        const heading = pictureRoomTitle(artText);
        const title = plan[String(room)]?.title || heading || node?.title;
        const resources = new Set((scan.scans.get(room)?.calls ?? []).map((num) => `logic:${num}`));
        for (const dependency of resourceUses(
          `logic:${room}`,
          content(`logic:${room}`),
          boundText,
          profile.value,
        ))
          resources.add(dependency);
        return { room, ...(title ? { title } : {}), pictures, resources: [...resources] };
      });
    const names: Record<string, string> = {};
    const bound = groupMetadata.value.bindings ?? snapshot.value?.read("bindings")?.content;
    if (typeof bound === "string") {
      try {
        const bindings = readBindingsDocument(bound);
        for (const binding of Object.values(bindings))
          names[`${binding.kind}:${binding.num}`] = numberedLabel(binding.kind, binding.num, {
            bindings,
          });
      } catch {
        /* Resource ids remain reachable. */
      }
    }
    return workspaceParts({
      keys,
      rooms,
      names,
      currentRoom: engine.roomMap.currentRoom.value,
      debugging:
        editor.debugging.value || debugPartOpen.value || (input.breakpointCount?.() ?? 0) > 0,
    });
  });
  // Parts is held only while the rename form can show: the room must still be listed (Undo can remove it).
  const renameActive = computed(
    () =>
      renamingRoom.value !== undefined &&
      groups.value.some((group) =>
        group.entries.some((entry) => entry.id === `room:${renamingRoom.value}`),
      ),
  );
  workspace.holdParts(() => renameActive.value);
  const roomThumbs = useNodeThumbs(engine.roomMap, () => engine.roomMap.graph.value.nodes);
  const thumbnails = computed<Readonly<Record<string, string>>>(() => {
    void engine.roomMap.thumbVersion.value;
    const result: Record<string, string> = {};
    for (const row of groups.value.flatMap((group) => group.entries)) {
      if (row.child || row.room === undefined) continue;
      const thumb = roomThumbs.value.get(row.room);
      if (thumb) result[row.id] = thumb;
    }
    return result;
  });
  watch(
    groups,
    (next) => {
      editor.parts.value = workspaceOpenParts(next).map((row) => ({
        id: row.key,
        title: row.label,
        run: () => openPart(row.key, undefined, "quick-open"),
      }));
    },
    { immediate: true },
  );

  const parsedWorld = computed<AuthoringState["world"]>(() => {
    const worldText = groupMetadata.value.world ?? content("world");
    let world: AuthoringState["world"] = { rooms: {}, facts: {}, quests: {} };
    if (typeof worldText === "string") {
      try {
        world = JSON.parse(worldText);
      } catch {
        /* Stored world may be unparseable during edits. */
      }
    }
    return pendingLaunches.value ? { ...world, launches: pendingLaunches.value } : world;
  });

  function roomName(room: number): string {
    return (
      parsedWorld.value.rooms?.[room]?.title ||
      groups.value.flatMap((group) => group.entries).find((entry) => entry.id === `room:${room}`)
        ?.title ||
      numberedLabel("room", room)
    );
  }
  const labels = computed(() => {
    void revision.value;
    // A name waiting for Update shows in the tab, as it does in the parts list.
    const { bindings } = groupMetadata.value;
    return projectLabelContext(
      { ...snapshot.value?.documents(), ...(bindings ? { bindings } : {}) },
      engine.roomMap.resources.value.profile ?? undefined,
    );
  });
  const DATA_LABELS: Record<string, string> = {
    uses: "References",
    state: "Game state",
    problems: "Problems",
    messages: "Messages",
    "debug:variables": "Variables",
    "debug:watch": "Watch",
    "debug:stack": "Call stack",
    "debug:breakpoints": "Breakpoints",
  };
  const tabRows = computed(() =>
    editor.tabs.value.map((key) => ({
      key,
      label: key.startsWith("launches:")
        ? `Launches · ${roomName(Number(key.slice(9)))}`
        : (DATA_LABELS[key] ??
          (key === "words"
            ? "WORDS"
            : key === "inventory"
              ? "OBJECTS"
              : key === "notes"
                ? "Notes"
                : documentLabel(key, labels.value))),
      dirty:
        draftMembership.value.includes(key) ||
        (key.startsWith("launches:") && draftMembership.value.includes("world")),
      missing:
        sessionOpen.value &&
        !key.startsWith("launches:") &&
        DATA_LABELS[key] === undefined &&
        !snapshot.value?.keys.includes(key) &&
        (key !== "notes" || (optimistic.value[key]?.length ?? 0) > 0),
    })),
  );

  /** Quiet right side of the shared status bar: size, then the AGI profile. */
  const statusMeta = computed(() => {
    const key = editor.selected.value;
    if (!key || !profile.value) return "";
    const registered = editor.statusMeta.value[key]?.();
    const size =
      registered ??
      (key.includes(":")
        ? native(key)?.length
        : ["words", "inventory", "notes", "bindings"].includes(key)
          ? text(key)?.length
          : undefined);
    return [
      size === undefined
        ? ""
        : typeof size === "string"
          ? size
          : `${size.toLocaleString("en")} bytes`,
      `AGI ${profile.value.id}`,
    ]
      .filter(Boolean)
      .join(" · ");
  });
  /** The game bar's room label: the room the game is in by name. */
  const currentRoomLabel = computed(() => {
    const room = engine.roomMap.currentRoom.value;
    if (room === null) return "";
    const label = groups.value
      .flatMap((group) => group.entries)
      .find((entry) => entry.room === room && !entry.child)?.title;
    const title = label ?? "";
    return numberedLabel("room", room, { name: title ?? "" }, "row");
  });

  const viewThumbnails = computed(() =>
    Object.fromEntries(
      (snapshot.value?.keys ?? [])
        .filter((key) => key.startsWith("view:"))
        .map((key) => [key, native(key)!]),
    ),
  );
  const guidedSounds = computed(() =>
    (groups.value.find((group) => group.label === "SOUNDS")?.entries ?? []).map((row) => ({
      sound: Number(row.key.split(":")[1]),
      name: row.label,
      bytes: soundBytes(row.key),
    })),
  );

  const guidedKind = ref<WorkspaceAction["kind"]>();
  const guidedCommand = ref("");
  /** Counts the actions added from the form, which starts empty after each. */
  const guidedAdded = ref(0);
  watch(
    editor.selected,
    (_key, left) => {
      // A place that has been shown stays behind; coming back keeps the reader's own.
      if (left === logicLocation.value?.key) logicLocation.value = undefined;
      guidedKind.value = undefined;
      guidedCommand.value = "";
    },
    { flush: "sync" },
  );

  /**
   * An open guided form validates against the working snapshot and follows every edit, drafts
   * included. Closed, it takes no snapshots, so typing in an editor stays light.
   */
  const guidedSnapshot = computed(() => {
    if (guidedKind.value === undefined) return undefined;
    void snapshot.value;
    void optimistic.value;
    void deletedParts.value;
    return workingSnapshot();
  });

  /**
   * Right-click on the game offers the current room's actions only while
   * Create is on stage; the play area derives that from the mode itself, so
   * the gesture has an owner before this lazily mounted workspace could
   * answer. An open menu still retires with the mode.
   */
  watch(
    () => input.creating(),
    (creating) => {
      if (!creating) gameRoomMenu.value = undefined;
    },
    { immediate: true },
  );
  watch(gameRoomMenu, (open) => {
    if (!open) return;
    const keys = (event: KeyboardEvent) => {
      if (event.key === "Escape") gameRoomMenu.value = undefined;
    };
    window.addEventListener("keydown", keys);
    onWatcherCleanup(() => window.removeEventListener("keydown", keys));
  });
  function pickRoomAction(kind: RoomActionKind): void {
    const menu = gameRoomMenu.value;
    gameRoomMenu.value = undefined;
    if (!menu) return;
    openPart(`logic:${menu.room}`);
    guidedKind.value = kind;
  }
  const unknownSentence = computed(() => {
    const typed = engine.unknownSentence.value;
    return typed?.room === engine.roomMap.currentRoom.value ? typed : undefined;
  });
  const logicLocation = ref<{
    key: string;
    line: number;
    /** How many lines an action just wrote there, to mark. */
    lines?: number;
    serial: number;
    start?: number;
    end?: number;
    changed?: StepPlace;
  }>();
  const documentLocation = ref<{
    key: string;
    serial: number;
    row?: number;
    start?: number;
    end?: number;
    launchId?: string;
    item?: number;
    changed?: StepPlace;
  }>();
  /**
   * Open the part that Undo or Redo changed, with the changed text in view. The open part comes
   * first. The screen stays as it is when the step took its part away, and in a PICTURE when the
   * step is a drag there, which its room's LOGIC holds.
   */
  function showStep(direction: "undo" | "redo", before: Record<string, ProjectContent>): void {
    if (!input.creating()) return;
    const after = project.workingDocuments.value;
    const changed = diffProjectDocuments(before, after).filter(({ content }) => content !== null);
    const shown = STEP_KINDS.flatMap((kind) =>
      changed.map(({ key }) => key).filter((key) => key.split(":")[0] === kind),
    );
    const step = direction === "undo" ? before : after;
    const drawn = shown.some((key) => project.drawnLogic.has(step[key]!));
    if (drawn && editor.selected.value?.startsWith("picture:")) return;
    const key =
      shown.find((part) => part === editor.selected.value) ??
      shown.find((part) => editor.tabs.value.includes(part)) ??
      shown[0];
    if (key === undefined) return;
    const room = key === editor.selected.value ? roomHint.value?.room : undefined;
    openPart(key, room, "select-tab");
    const from = before[key];
    const to = after[key];
    if (typeof from !== "string" || typeof to !== "string") return;
    const focus = !!document.activeElement?.matches(".workspace-editor textarea");
    const place = { offset: changeEnd(from, to), focus };
    const serial = (logicLocation.value?.serial ?? 0) + (documentLocation.value?.serial ?? 0) + 1;
    if (key.startsWith("logic:"))
      logicLocation.value = { key, line: lineOf(to, place.offset), serial, changed: place };
    else if (!key.startsWith("picture:")) documentLocation.value = { key, serial, changed: place };
  }
  function revealProblem(problem: ProjectEditDiagnostic): void {
    const key = problem.navigation?.key ?? problem.document;
    documentLocation.value = {
      ...problem,
      ...problem.navigation,
      key,
      serial: (documentLocation.value?.serial ?? 0) + 1,
    };
    if (key.startsWith("logic:")) {
      const source = text(key) ?? "";
      logicLocation.value = {
        key,
        line: problem.start === undefined ? 1 : lineOf(source, problem.start),
        serial: (logicLocation.value?.serial ?? 0) + 1,
        ...(problem.start === undefined ? {} : { start: problem.start }),
        ...(problem.end === undefined ? {} : { end: problem.end }),
      };
    }
    openPart(key);
  }
  function openWordLogic(logic: number, line: number): void {
    const key = `logic:${logic}`;
    logicLocation.value = { key, line, serial: (logicLocation.value?.serial ?? 0) + 1 };
    openPart(key);
  }
  /** The Views list's "Set in": one LOGIC line that places the figure. */
  function revealFigure(place: PlacementLine): void {
    const key = `logic:${place.logic}`;
    const source = text(key);
    if (source !== undefined)
      logicLocation.value = {
        key,
        line: lineOf(source, place.offset),
        serial: (logicLocation.value?.serial ?? 0) + 1,
      };
    openPart(key);
  }
  /** Objects that lie in a room whose own LOGIC never names them: the game shows nothing there. */
  const unseenObjects = computed(() => {
    const bindings = readBindingsDocument(text("bindings") ?? "{}");
    const rows = JSON.parse(text("inventory") ?? "[]") as { name: string; startingRoom: number }[];
    return rows.flatMap(({ name, startingRoom }, item) => {
      const source = project.workingDocuments.value[`logic:${startingRoom}`];
      const inRoom = startingRoom > 0 && startingRoom < 255;
      return inRoom && typeof source === "string" && !namesItem(source, bindings, item)
        ? [{ item, name, room: startingRoom }]
        : [];
    });
  });
  function showObject(item: number): void {
    const object = unseenObjects.value.find((entry) => entry.item === item);
    if (!object) return;
    openPart(`logic:${object.room}`);
    guidedCommand.value = object.name;
    guidedKind.value = "add-item";
  }
  function wordResponse(room: number, command: string): void {
    openPart(`logic:${room}`);
    guidedCommand.value = command;
    guidedKind.value = "response";
  }
  async function wordChange(
    action: { from: number; to: number; word?: string } | { remove: string },
  ): Promise<void> {
    const active = getConnection();
    if (!active || editingPaused.value) return;
    try {
      await flushWriteBuffers(active);
      if (!ownsConnection(active)) return;
      const { changeMeaning, removeMeaningWord } = await import("./wordsAnalysis.ts");
      if (!ownsConnection(active) || editingPaused.value) return;
      const captured = active.owner.workingSnapshot();
      const document = captured.read("words")!.content;
      const words =
        typeof document === "string"
          ? (JSON.parse(document) as [string, number][])
          : parseWordsTok(document).map(({ word, id }) => [word, id] as [string, number]);
      const changes =
        "remove" in action
          ? removeMeaningWord(words, captured.documents(), action.remove, profile.value)
          : changeMeaning(words, captured.documents(), action, profile.value);
      const result = await engine.submitProjectEdit({
        changes,
        origin: "words",
        author: "creator",
        label:
          "remove" in action
            ? `Removed word ${action.remove}`
            : `Changed meaning ${action.from} to ${action.to}`,
      });
      if (!ownsConnection(active)) return;
      if (!["committed", "unchanged", "draft"].includes(result.status))
        throw new Error("Check Problems before changing this meaning.");
      draftChanged(true);
      if (!editor.tabs.value.includes("words")) editor.tabs.value.push("words");
      editor.error.value = "";
      refresh();
    } catch (cause) {
      if (!ownsConnection(active)) return;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
  /**
   * Run a room action. `stay` keeps the open part and the action form, so a
   * Door's "New room" adds the room and goes on with the Door. Returns the room
   * an add-room made.
   */
  async function guidedAction(
    action: WorkspaceAction,
    options: { stay?: boolean } = {},
  ): Promise<number | undefined> {
    const active = getConnection();
    if (!active || editingPaused.value || actionBusy.value) return undefined;
    let added: number | undefined;
    const finish = beginAction(active);
    try {
      await flushWriteBuffers(active);
      if (!ownsConnection(active) || editingPaused.value) return;
      const capture = active.owner.workingSnapshot();
      const prepared = prepareWorkspaceAction(capture, profile.value.id, action);
      if (!prepared.ok) throw new Error(prepared.message);
      const result = await engine.submitProjectEdit({
        changes: prepared.changes,
        label: prepared.label,
        origin: "logic",
        author: "creator",
      });
      if (!ownsConnection(active)) return;
      if (!["committed", "unchanged", "draft"].includes(result.status))
        throw new Error("The action could not build. Check Problems and retry.");
      if (action.kind === "response") {
        const entry = engine.playerSentences.value.find(
          (row) => row.room === action.room && row.text === action.command,
        );
        if (entry) engine.resolvePlayerSentence(entry);
      }
      if (action.kind === "make-room") {
        refresh();
        const key = prepared.changes.find((change) => change.key.startsWith("logic:"))?.key;
        if (key) madeRoomArt[key] = action.key;
        if (key) openPart(key);
      }
      if (action.kind === "add-room") {
        const logicKey = prepared.changes.find((change) => change.key.startsWith("logic:"))?.key;
        const room = logicKey ? Number(logicKey.slice(6)) : undefined;
        const key =
          prepared.changes.find((change) => change.key.startsWith("picture:"))?.key ?? logicKey;
        if (key && !options.stay) openPart(key);
        if (room !== undefined) {
          added = room;
          renamingRoom.value = room;
          // Naming in place stays visible where the + lives, also on the phone.
          if (!options.stay) editor.partsOpen.value = true;
        }
      }
      if ("room" in action) {
        const added = prepared.showCode.find((entry) => entry.key === `logic:${action.room}`);
        const [first] = added?.lines ?? [];
        if (first)
          logicLocation.value = {
            key: added!.key,
            line: first.start,
            lines: first.end - first.start + 1,
            serial: (logicLocation.value?.serial ?? 0) + 1,
          };
      }
      if (action.kind === "add-item") {
        // A new drawing opens for the Pencil.
        const drawing = prepared.changes.find((change) => change.key.startsWith("view:"))?.key;
        if (drawing) openPart(drawing);
      }
      if (action.kind === "boilerplate") {
        const key = prepared.changes.find((change) => change.key.startsWith("logic:"))?.key;
        if (key) openPart(key);
      }
      draftChanged(true);
      if (!options.stay && guidedKind.value !== undefined) {
        guidedKind.value = undefined;
        guidedCommand.value = "";
        guidedAdded.value++;
      }
      editor.error.value = "";
    } catch (cause) {
      if (!ownsConnection(active)) return;
      editor.error.value = String(cause instanceof Error ? cause.message : cause);
    } finally {
      finish();
      if (ownsConnection(active)) refresh();
    }
    return added;
  }

  async function deletePart(key: string, room?: number): Promise<void> {
    const review = partRemovalReview.value;
    const active = getConnection();
    if (!active || editingPaused.value || actionBusy.value) {
      partRemovalReview.value = undefined;
      return;
    }
    const { owner } = active;
    let changes: readonly ProjectChange[] | undefined;
    const finish = beginAction(active);
    try {
      await flushWriteBuffers(active);
      if (!ownsConnection(active) || editingPaused.value) {
        if (partRemovalReview.value === review) partRemovalReview.value = undefined;
        return;
      }
      const captured = owner.workingSnapshot();
      if (!captured.read(key)) {
        if (partRemovalReview.value === review) partRemovalReview.value = undefined;
        return;
      }
      const plan = preparePartDraftRemoval(captured, key, profile.value, room);
      if (room !== undefined || plan.problems.length) {
        deleteRoomTests.value = true;
        partRemovalReview.value = {
          owner,
          snapshot: captured,
          key,
          ...(room === undefined ? {} : { room }),
          plan,
        };
      } else changes = plan.changes;
    } catch (cause) {
      if (!ownsConnection(active)) return;
      if (partRemovalReview.value === review) partRemovalReview.value = undefined;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      finish();
    }
    if (changes) {
      try {
        applyPartRemoval(changes);
      } catch (cause) {
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
      }
    }
  }
  function applyPartRemoval(changes: readonly ProjectChange[]): void {
    if (!session.value || editingPaused.value || actionBusy.value) {
      partRemovalReview.value = undefined;
      return;
    }
    session.value?.drafts().stageTransaction(changes);
    partRemovalReview.value = undefined;
    editor.error.value = "";
    buildErrorLocation.value = undefined;
    draftChanged(true);
    if (editor.selected.value && deletedParts.value.includes(editor.selected.value))
      openPart("problems");
  }
  async function confirmPartRemoval(): Promise<void> {
    const review = partRemovalReview.value;
    if (
      !session.value ||
      !review ||
      session.value !== review.owner ||
      editingPaused.value ||
      actionBusy.value
    ) {
      partRemovalReview.value = undefined;
      return;
    }
    if (
      diffProjectDocuments(
        review.snapshot.documents(),
        session.value!.workingSnapshot().documents(),
      ).length
    ) {
      await deletePart(review.key, review.room);
      return;
    }
    const plan = preparePartDraftRemoval(
      review.snapshot,
      review.key,
      profile.value,
      review.room,
      deleteRoomTests.value,
    );
    applyPartRemoval(plan.changes);
  }
  async function add(group: string, option?: string): Promise<void> {
    if (editingPaused.value || actionBusy.value) return;
    if (group === "SHARED LOGIC" && option !== undefined && option !== "empty") {
      await guidedAction({ kind: "boilerplate", part: option as "menus" | "game-over" | "score" });
      return;
    }
    if (group === "WORDS" || group === "OBJECTS") {
      const key = group === "WORDS" ? "words" : "inventory";
      const source = text(key);
      const rows = typeof source === "string" ? (JSON.parse(source) as unknown[]) : [];
      if (group === "WORDS") {
        rows.push(["word", nextWordGroup(rows as [string, number][])]);
      } else rows.push({ name: "Object", startingRoom: 0 });
      edit(key, JSON.stringify(rows));
      openPart(key);
      // As with the table's own Add object, typing names the new row.
      if (group === "OBJECTS")
        documentLocation.value = {
          key,
          row: rows.length - 1,
          serial: (documentLocation.value?.serial ?? 0) + 1,
        };
      return;
    }
    if (group === "SHARED LOGIC") {
      const used = occupiedProjectNumbers(
        workingSnapshot()?.documents() ?? {},
        "logic",
        profile.value,
      );
      let num = 1;
      while (used.has(num) && num < 256) num++;
      if (num > 255) {
        editor.error.value = "This resource group is full. Edit an existing part.";
        return;
      }
      edit(`logic:${num}`, "return;\n");
      openPart(`logic:${num}`);
      return;
    }
    if (group === "ROOMS") {
      await guidedAction({ kind: "add-room", title: "" });
      return;
    }
    const kind = group === "PICTURES" ? "picture" : group === "VIEWS" ? "view" : "sound";
    const active = getConnection();
    if (!active) return;
    const finish = beginAction(active);
    try {
      const view = kind === "view" ? await import("../../../../src/view/view.ts") : undefined;
      const sound =
        kind === "sound" ? await import("../../../../src/sound/document.ts") : undefined;
      const presets =
        kind === "sound" ? await import("../../../../src/sound/presets.ts") : undefined;
      if (editingPaused.value || !ownsConnection(active)) return;
      // Allocate after the imports, inside the busy turn they belong to, using
      // existing resource slots so deleting and re-adding a referenced picture
      // restores its number cleanly.
      const used = new Set(
        Object.keys(workingSnapshot()?.documents() ?? {})
          .filter((key) => key.startsWith(`${kind}:`))
          .map((key) => Number(key.split(":")[1])),
      );
      let num = 1;
      while (used.has(num) && num < 256) num++;
      if (num > 255) {
        editor.error.value = "This resource group is full. Edit an existing part.";
        return;
      }
      // A new picture is blank and white: `end` alone compiles to one 0xff byte.
      if (kind === "picture") edit(`picture:${num}`, "end\n");
      else if (kind === "view") {
        edit(
          `view:${num}`,
          view!.buildView({
            loops: [
              {
                cels: [
                  {
                    width: 8,
                    height: 8,
                    transparentColor: 15,
                    pixels: new Uint8Array(64).fill(15),
                  },
                ],
              },
            ],
          }),
        );
      } else {
        edit(
          `sound:${num}`,
          presets!
            .applySoundPreset(
              sound!.createSoundDocument({ profileId: profile.value.id }),
              "discovery",
            )
            .encode(),
        );
      }
      openPart(`${kind}:${num}`);
    } catch (cause) {
      if (!ownsConnection(active)) return;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      finish();
    }
  }

  onScopeDispose(() => {
    window.removeEventListener("dragover", musicDrag, true);
    window.removeEventListener("drop", dropMusic, true);
    gameRoomMenu.value = undefined;
  });

  return {
    roomHint,
    renamingRoom,
    openPart,
    nameState,
    renameRoom,
    musicDrop,
    musicDropTarget,
    addImportedSound,
    groups,
    thumbnails,
    parsedWorld,
    roomName,
    labels,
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
    showStep,
    openWordLogic,
    revealFigure,
    unseenObjects,
    showObject,
    wordResponse,
    wordChange,
    guidedAction,
    deleteRoomTests,
    partRemovalReview,
    deletePart,
    confirmPartRemoval,
    add,
  };
}
