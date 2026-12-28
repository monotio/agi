/** Runtime room launching, visiting, live preview and direct placement for Create. */
import { numberedLabel } from "../../../../src/logic/numberedLabels.ts";
import {
  addLaunch,
  newLaunchId,
  type Launch,
  type RoomLaunches,
} from "../../../../src/authoring/launches.ts";
import { inspectLaunches, repairLaunches } from "./launchRecovery.ts";
import {
  roomPlacements,
  moveRoomPlacement,
  type RoomPlacement,
} from "../../../../src/authoring/roomPlacements.ts";
import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import { workspaceStudioContext } from "./studioContext.ts";
import type { PlayHereTarget } from "../../../../src/runtime/playHere.ts";
import type { EngineStateReport, ScreenObjectState } from "../../../../src/runtime/engine.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import type { EngineApi } from "../../engine/engineContext.ts";
import type { createWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import type { useWorkspaceSession } from "./useWorkspaceSession.ts";
import type { useWorkspaceParts } from "./useWorkspaceParts.ts";
import type { useWorkspaceDebug } from "./useWorkspaceDebug.ts";
import type { ContextAction } from "./ContextActions.vue";
import { VOCABULARY } from "../../../../src/vocabulary.ts";

export function useWorkspaceLaunches(input: {
  creating: () => boolean;
  engine: EngineApi;
  editor: ReturnType<typeof createWorkspaceEditor>;
  project: ReturnType<typeof useWorkspaceSession>;
  parts: ReturnType<typeof useWorkspaceParts>;
  profile: () => AgiProfile;
  debug: ReturnType<typeof useWorkspaceDebug>["debug"];
}) {
  const { engine, editor, project, parts } = input;
  const profile = computed(input.profile);
  const {
    snapshot,
    groupMetadata,
    deletedParts,
    draftMembership,
    placementPreviews,
    madeRoomArt,
    editingPaused,
    actionBusy,
    writeConflict,
    imagePanel,
    imageGenerate,
    revision,
    files,
    native,
    text,
    edit,
    editLaunches,
    flushWorkspace,
    draftChanged,
  } = project;
  const { roomHint, groups, parsedWorld, labels, openPart, guidedAction } = parts;
  const debug = input.debug;
  let retired = false;
  const launchRecovery = computed(() => inspectLaunches(parsedWorld.value));
  function openLaunchRepair(requestedRoom?: number): void {
    const room = launchRecovery.value.room ?? requestedRoom;
    if (room !== undefined) openPart(`launches:${room}`, room);
  }
  watch(
    () => launchRecovery.value.error,
    (error) => {
      if (error && input.creating() && !editor.selected.value) openLaunchRepair();
    },
  );
  function repairSavedLaunches(): void {
    if (editingPaused.value) return;
    try {
      editLaunches(repairLaunches(parsedWorld.value).launches ?? {});
    } catch (cause) {
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }

  const livePreview = shallowRef<{
    state: EngineStateReport | null;
    objects: readonly ScreenObjectState[];
  }>({ state: null, objects: [] });
  let previewRead = 0;
  async function readLivePreview(): Promise<void> {
    const ticket = ++previewRead;
    const [state, objects] = await Promise.all([
      engine.readEngineState().catch(() => null),
      engine.readObjects().catch(() => []),
    ]);
    if (ticket === previewRead && !retired) livePreview.value = { state, objects };
  }
  /** Heartbeats of the running game that check again after a selection, update or room change. */
  const LIVE_RECHECKS = 8;
  let liveRechecksLeft = 0;
  watch(
    [editor.selected, revision, engine.roomMap.currentRoom],
    () => {
      liveRechecksLeft = LIVE_RECHECKS;
      void readLivePreview();
    },
    { immediate: true },
  );

  let studioContextKey = "";
  let admittedStudioContext: ReturnType<typeof workspaceStudioContext>;
  const studioContext = computed(() => {
    const documents = { ...snapshot.value?.lastAdmissibleBuild?.documents() };
    const world = snapshot.value?.read("world")?.content;
    if (world === undefined) delete documents["world"];
    else documents["world"] = world;
    const rooms = engine.roomMap.graph.value.nodes.map((node) => ({
      room: node.room,
      title: node.title ?? "",
    }));
    const key = JSON.stringify([revision.value, documents["bindings"], documents["world"], rooms]);
    if (key === studioContextKey && admittedStudioContext) return admittedStudioContext;
    studioContextKey = key;
    return (admittedStudioContext = workspaceStudioContext(
      files.value,
      documents,
      profile.value,
      rooms,
    ));
  });
  const pictureWalks = computed(() =>
    Object.fromEntries(
      editor.retained.value
        .filter((key) => key.startsWith("picture:"))
        .map((key) => {
          const request = editor.studioRequests.value[key];
          const uses = groups.value
            .flatMap((group) => group.entries)
            .filter((row) => row.key === key && row.room !== undefined);
          const room =
            roomHint.value?.key === key
              ? roomHint.value.room
              : (request?.room ??
                uses.find((row) => row.room === engine.roomMap.currentRoom.value)?.room ??
                uses[0]?.room);
          return [key, room === undefined || room < 1 ? null : studioContext.value.room(room)];
        }),
    ),
  );
  const viewContexts = computed(() =>
    Object.fromEntries(
      editor.retained.value
        .filter((key) => key.startsWith("view:"))
        .map((key) => [
          key,
          studioContext.value.view(
            Number(key.slice(5)),
            engine.roomMap.currentRoom.value ?? undefined,
          ),
        ]),
    ),
  );
  /** What uses each open VIEW: the running game knows the last update, Parts the edits since. */
  const viewUsages = computed(() =>
    Object.fromEntries(
      Object.entries(viewContexts.value).map(([key, context]) => {
        const edited = groups.value
          .flatMap((group) => group.entries)
          .flatMap((row) => (row.key === key ? (row.usedIn ?? []) : []));
        const all = (nums: readonly number[] = []) =>
          [...new Set([...nums, ...edited])].sort((a, b) => a - b);
        const { rooms, logics, dynamic = false } = context?.usage ?? {};
        return [key, { rooms: all(rooms), logics: all(logics), dynamic }];
      }),
    ),
  );
  const selectedRoom = computed(() => {
    const key = editor.selected.value;
    if (!key) return undefined;
    if (key === "map") {
      const room = engine.roomMap.selected.value;
      return room && snapshot.value?.keys.includes(`logic:${room}`) ? room : undefined;
    }
    if (key.startsWith("launches:")) {
      const room = Number(key.slice(9));
      return Number.isFinite(room) ? room : undefined;
    }
    const uses = key.startsWith("view:")
      ? (viewUsages.value[key]?.rooms ?? [])
      : groups.value
          .flatMap((group) => group.entries)
          .filter((row) => row.key === key && row.room !== undefined)
          .map((row) => row.room!);
    if (roomHint.value?.key === key && uses.includes(roomHint.value.room))
      return roomHint.value.room;
    const current = engine.roomMap.currentRoom.value;
    if (
      key.startsWith("view:") &&
      current !== null &&
      (viewUsages.value[key]?.logics.includes(0) ||
        (livePreview.value.state?.vars[0] === current &&
          livePreview.value.objects.some((object) => object.view === Number(key.slice(5)))))
    )
      return current;
    return uses.find((room) => room === current) ?? uses[0];
  });
  const rememberedLaunches = ref<Record<string, string>>({});
  watch(
    [
      selectedRoom,
      engine.roomMap.currentRoom,
      snapshot,
      groupMetadata,
      groups,
      deletedParts,
      launchRecovery,
    ],
    () => {
      const room = selectedRoom.value ?? engine.roomMap.currentRoom.value ?? undefined;
      const removed = [room, engine.roomMap.currentRoom.value].some(
        (target) =>
          target !== undefined &&
          target !== null &&
          (deletedParts.value.includes(`logic:${target}`) ||
            (snapshot.value?.read(`logic:${target}`) === undefined &&
              snapshot.value?.lastAdmissibleBuild?.documents()[`logic:${target}`] !== undefined)),
      );
      let world: {
        rooms?: Record<string, { title?: string }>;
        launches?: Record<string, { selected?: string; entries: Launch[] }>;
      } = {};
      try {
        world = JSON.parse(
          String(groupMetadata.value.world ?? snapshot.value?.read("world")?.content ?? "{}"),
        );
      } catch {
        /* Room identities stay available. */
      }
      const launches = launchRecovery.value.launches;
      const choices = room === undefined ? undefined : launches[room];
      editor.launchChoices.value = choices?.entries ?? [];
      const selectionKey = `monotio_agi.workspaceLaunch.${engine.currentGame()?.projectId}.${room}`;
      let selected = choices?.selected ?? "carry";
      try {
        selected =
          rememberedLaunches.value[selectionKey] ?? localStorage.getItem(selectionKey) ?? selected;
      } catch {
        selected = rememberedLaunches.value[selectionKey] ?? selected;
      }
      editor.selectedLaunch.value =
        selected === "beginning" ||
        selected === "carry" ||
        selected === "my-game" ||
        editor.launchChoices.value.some((entry) => entry.id === selected)
          ? selected
          : "carry";
      // The display describes a deleted active room's fallback; the worker owns its admission.
      editor.actionBeginning.value = removed;
      editor.actionRoom.value = room;
      editor.actionRoomName.value =
        room === undefined
          ? ""
          : world.rooms?.[room]?.title ||
            groups.value
              .flatMap((group) => group.entries)
              .find((entry) => entry.id === `room:${room}`)?.title ||
            numberedLabel("room", room);
    },
    { immediate: true },
  );
  async function selectLaunch(id: string): Promise<void> {
    const room = editor.actionRoom.value;
    if (room !== undefined) await selectRoomLaunch(room, id);
  }
  async function showRoom(room: number): Promise<void> {
    // Show answers the Create it was clicked in: leaving Create, even for a
    // moment, a newer launch, or another run taking the game while the save
    // finishes cancels it before it moves anything.
    const serial = launchSerial;
    const owner = engine.getProjectSession();
    const runToken = owner?.runToken;
    await flushWorkspace();
    if (
      retired ||
      !input.creating() ||
      serial !== launchSerial ||
      engine.getProjectSession() !== owner ||
      owner?.closed === true ||
      owner?.runToken !== runToken
    )
      return;
    const picture = groups.value
      .flatMap((group) => group.entries)
      .find((row) => row.room === room && row.key.startsWith("picture:"));
    if (picture) openPart(picture.key);
    await runSelectedLaunch({ room, beginning: false, fromMyGame: false });
  }
  editor.selectLaunch.value = selectLaunch;
  editor.showRoom.value = showRoom;
  let launchSerial = 0;
  async function runSelectedLaunch(
    entry?: {
      room: number;
      beginning: boolean;
      fromMyGame: boolean;
      state?: Launch;
    },
    current?: () => boolean,
  ): Promise<void> {
    const active = project.getConnection();
    if (!active || current?.() === false) return;
    const serial = ++launchSerial;
    const room = entry?.room ?? editor.actionRoom.value;
    if (room === undefined) throw new Error("Open a room to play it.");
    const state =
      entry === undefined
        ? editor.launchChoices.value.find((choice) => choice.id === editor.selectedLaunch.value)
        : entry.state;
    const result = await engine.launchRoom(room, {
      beginning: entry?.beginning ?? editor.selectedLaunch.value === "beginning",
      fromMyGame: entry?.fromMyGame ?? editor.selectedLaunch.value === "my-game",
      ...(state ? { state } : {}),
    });
    if (!project.ownsConnection(active) || current?.() === false) return;
    if (!result.ok) {
      if (result.unbuiltRoom !== undefined) project.missingRoomMessage.value = result.reason!;
      throw new Error(result.reason ?? "Launch could not start. Try again.");
    }
    if (serial === launchSerial && input.creating()) {
      returnRoom.value = result.returnRoom;
      visitingRoom.value = result.room;
    }
  }

  const unusedArt = computed(
    () =>
      (editor.kind.value === "picture" || editor.kind.value === "view") &&
      selectedRoom.value === undefined,
  );
  // A VIEW that LOGIC picks at run time counts as used once the running room shows it. An update
  // restarts the room, and a read before the room's first cycle finds no objects yet, so while the
  // note says unused, the next few heartbeats in which the game ran check again. Then the reads stop:
  // a view left open does not keep the worker and Create busy for the rest of the session.
  watch(
    () => (unusedArt.value && editor.kind.value === "view" ? engine.currentCycle.value : undefined),
    (cycle) => {
      if (cycle === undefined || liveRechecksLeft <= 0) return;
      liveRechecksLeft--;
      void readLivePreview();
    },
  );
  const contextActions = computed(() => {
    const actions: ContextAction[] = [];
    const disabled = actionBusy.value || editingPaused.value;
    const title = writeConflict.value
      ? "Editing is paused. Download your unsaved edits, then reload."
      : "";
    const kind = editor.kind.value;
    if (kind === "picture" || kind === "view") {
      actions.push(
        {
          id: "trace",
          label: kind === "picture" ? VOCABULARY.traceImage.label : VOCABULARY.makeCels.label,
          disabled,
          title,
          run: () => {
            imagePanel.value = editor.selected.value;
            imageGenerate.value = false;
          },
        },
        {
          id: "generate",
          label: "Generate",
          disabled,
          title,
          run: () => {
            imagePanel.value = editor.selected.value;
            imageGenerate.value = true;
          },
        },
      );
    }
    // A room is drawn by its PICTURE. A VIEW is a thing in a room, so it goes into one instead.
    if (unusedArt.value && kind === "picture")
      actions.push({
        id: "make-room",
        label: "Make it a room",
        disabled,
        title,
        run: () => guidedAction({ kind: "make-room", key: editor.selected.value! }),
      });
    return actions;
  });

  /** The context row shows only when the open tab has visible primary controls. */
  const contextRow = computed(() => {
    const kind = editor.kind.value;
    const hasGuided =
      (kind === "logic" || kind === "picture") &&
      selectedRoom.value !== undefined &&
      snapshot.value !== undefined;
    return (
      Boolean(debug.value?.stopped.value) ||
      Boolean(editor.debugStatus.value) ||
      hasGuided ||
      contextActions.value.length > 0 ||
      unusedArt.value ||
      kind === "picture"
    );
  });

  const returnRoom = ref<number>();
  const visitingRoom = ref<number>();
  const visitBusy = ref(false);
  watch(
    project.session,
    () => {
      visitBusy.value = false;
      returnRoom.value = visitingRoom.value = undefined;
    },
    { flush: "sync" },
  );

  watch(
    () => input.creating(),
    () => {
      launchSerial++;
    },
  );
  watch([editor.selected, roomHint, () => input.creating()], () => {
    if (input.creating()) return;
    returnRoom.value = visitingRoom.value = undefined;
    // "Updated · … restarted" reports this visit's update; Play ends the visit.
    editor.updateResult.value = "";
    editor.updatedParts.value = 0;
  });

  let returningRemovedRoom = false;
  watch(snapshot, async (current) => {
    const room = engine.roomMap.currentRoom.value;
    if (
      !input.creating() ||
      returningRemovedRoom ||
      returnRoom.value === undefined ||
      room === null ||
      !current ||
      current.keys.includes(`logic:${room}`)
    )
      return;
    returningRemovedRoom = true;
    const selected = editor.selected.value;
    const art = selected && madeRoomArt[selected];
    if (selected && art && !current.keys.includes(selected) && current.keys.includes(art))
      openPart(art);
    try {
      await backToGame(false);
    } finally {
      returningRemovedRoom = false;
    }
  });
  async function backToGame(openRoom = true): Promise<void> {
    const active = project.getConnection();
    if (!active || visitBusy.value) return;
    visitBusy.value = true;
    try {
      await flushWorkspace();
      if (!project.ownsConnection(active)) return;
      const result = await engine.visitRoom("back");
      if (!project.ownsConnection(active)) return;
      if (!result.ok) throw new Error(result.reason);
      returnRoom.value = visitingRoom.value = undefined;
      // The map shows every room already.
      if (openRoom && editor.selected.value !== "map") {
        const picture = groups.value
          .flatMap((group) => group.entries)
          .find((row) => row.room === result.room && row.key.startsWith("picture:"));
        if (picture) openPart(picture.key);
        else editor.selected.value = undefined;
      }
    } catch (cause) {
      if (!project.ownsConnection(active)) return;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    } finally {
      if (project.ownsConnection(active)) visitBusy.value = false;
    }
  }

  const previewCyclers = computed(() =>
    livePreview.value.objects.map(({ num, view, loop, cycling, cycleTime }) => ({
      num,
      view,
      loop,
      cycling,
      cycleTime,
    })),
  );
  async function playHere(target: PlayHereTarget): Promise<void> {
    const active = project.getConnection();
    if (!active) return;
    try {
      await flushWorkspace();
      if (!project.ownsConnection(active)) return;
      const result = await engine.playHere(target);
      if (!project.ownsConnection(active)) return;
      if (!result.ok) throw new Error(result.reason);
      editor.focus.value = false;
      document.querySelector<HTMLInputElement>('[data-testid="input-line"]')?.focus();
    } catch (cause) {
      if (!project.ownsConnection(active)) return;
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }

  const placementInput = computed(() => {
    try {
      return {
        room: selectedRoom.value ?? 0,
        sources: Object.fromEntries(
          (snapshot.value?.keys ?? [])
            .filter((key) => key.startsWith("logic:"))
            .flatMap((key) => {
              const source = text(key);
              return source === undefined ? [] : [[key, source]];
            }),
        ),
        bindings: readBindingsDocument(
          String(groupMetadata.value.bindings ?? text("bindings") ?? "{}"),
        ),
      };
    } catch {
      // An unfinished bindings draft supplies no provable figures.
      return undefined;
    }
  });
  const figures = computed(() => {
    if (selectedRoom.value === undefined || !placementInput.value) return [];
    return roomPlacements(placementInput.value);
  });
  const visiblePlacementPreviews = computed(() =>
    Object.fromEntries(
      Object.entries(placementPreviews.value).flatMap(([key, preview]) => {
        const figure = figures.value.find(
          (figure) =>
            figure.object === preview.object &&
            figure.logic === preview.logic &&
            figure.x === preview.x &&
            figure.y === preview.y,
        );
        return preview.room === selectedRoom.value &&
          figure &&
          draftMembership.value.includes(`logic:${preview.logic}`)
          ? [
              [
                key,
                `${numberedLabel("logic", preview.logic, labels.value, "row")} · ${preview.command}(o${preview.object}, ${preview.startX}, ${preview.startY}) → (${preview.x}, ${preview.y})`,
              ],
            ]
          : [];
      }),
    ),
  );
  function placeFigure(figure: RoomPlacement, x: number, y: number): void {
    if (editingPaused.value || !placementInput.value) return;
    try {
      const source = moveRoomPlacement(placementInput.value, figure, x, y);
      const key = `logic:${figure.logic}`;
      const previewKey = `${selectedRoom.value}:${figure.object}`;
      const previous = placementPreviews.value[previewKey];
      placementPreviews.value = {
        ...placementPreviews.value,
        [previewKey]: {
          room: selectedRoom.value!,
          logic: figure.logic,
          object: figure.object,
          startX: previous?.startX ?? figure.x!,
          startY: previous?.startY ?? figure.y!,
          x,
          y,
          command: figure.command,
        },
      };
      project.drawnLogic.add(source);
      edit(key, source);
      if (!editor.tabs.value.includes(key)) editor.tabs.value.push(key);
      draftChanged(true);
    } catch (cause) {
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }

  function roomLaunches(room: number): RoomLaunches | undefined {
    return launchRecovery.value.launches[room];
  }
  function roomSelectedLaunch(room: number): string | undefined {
    const key = `monotio_agi.workspaceLaunch.${engine.currentGame()?.projectId}.${room}`;
    const remembered = rememberedLaunches.value[key];
    if (remembered !== undefined) return remembered;
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) return stored;
    } catch {
      /* Fall back to the project's default. */
    }
    return launchRecovery.value.launches[room]?.selected;
  }
  function roomPictureBytes(room: number): Uint8Array | undefined {
    const direct = native(`picture:${room}`);
    if (direct) return direct;
    const group = groups.value.find((g) => g.entries.some((e) => e.room === room));
    const picEntry = group?.entries.find((e) => e.key.startsWith("picture:"));
    if (picEntry) return native(picEntry.key);
    return undefined;
  }
  const allRooms = computed<readonly { room: number; title: string }[]>(() => {
    const map = new Map<number, string>();
    for (const node of engine.roomMap.graph.value.nodes) {
      map.set(node.room, node.title ?? "");
    }
    if (parsedWorld.value.rooms) {
      for (const [key, r] of Object.entries(parsedWorld.value.rooms)) {
        const roomNum = Number(key);
        if (Number.isFinite(roomNum) && r.title) {
          map.set(roomNum, r.title);
        }
      }
    }
    for (const group of groups.value) {
      for (const entry of group.entries) {
        if (entry.room !== undefined && !map.get(entry.room)) {
          map.set(entry.room, entry.title ?? "");
        }
      }
    }
    return [...map.entries()].sort(([a], [b]) => a - b).map(([room, title]) => ({ room, title }));
  });
  const parsedInventory = computed<readonly { num: number; name: string }[]>(() => {
    const invText = text("inventory");
    if (!invText) return [];
    try {
      const list = JSON.parse(invText) as { name: string; startingRoom?: number }[];
      return list.map((item, index) => ({ num: index, name: item.name }));
    } catch {
      return [];
    }
  });
  function editRoomLaunches(room: number, launches: RoomLaunches): void {
    if (editingPaused.value) return;
    const currentLaunches = { ...parsedWorld.value.launches };
    if (launches.entries.length === 0) {
      delete currentLaunches[String(room)];
    } else {
      currentLaunches[String(room)] = launches;
    }
    try {
      editLaunches(currentLaunches);
    } catch (cause) {
      editor.error.value = cause instanceof Error ? cause.message : String(cause);
    }
  }
  async function selectRoomLaunch(room: number, id: string): Promise<void> {
    // The choice is a browser preference (it never joins the project or its Undo).
    const key = `monotio_agi.workspaceLaunch.${engine.currentGame()?.projectId}.${room}`;
    rememberedLaunches.value = { ...rememberedLaunches.value, [key]: id };
    if (editor.actionRoom.value === room) editor.selectedLaunch.value = id;
    try {
      localStorage.setItem(key, id);
    } catch {
      /* Keep this session's selection, like its open tabs. */
    }
  }
  function openLaunchEditor(mode: "new" | "edit", room: number): void {
    const tabKey = `launches:${room}`;
    if (mode === "new") {
      if (launchRecovery.value.error) {
        openLaunchRepair(room);
        return;
      }
      try {
        const currentLaunches = roomLaunches(room);
        const id = newLaunchId(currentLaunches);
        const count = (currentLaunches?.entries.length ?? 0) + 1;
        const name = `Launch ${count}`;
        const nextWorld = addLaunch(parsedWorld.value, room, { id, name });
        editLaunches(nextWorld.launches ?? {});
      } catch (cause) {
        editor.error.value = cause instanceof Error ? cause.message : String(cause);
        return;
      }
    }
    openPart(tabKey, room);
  }

  watch(
    project.session,
    (owner) => {
      editor.openLaunchEditor.value = owner ? openLaunchEditor : undefined;
    },
    { immediate: true, flush: "sync" },
  );

  onScopeDispose(() => {
    retired = true;
    if (editor.selectLaunch.value === selectLaunch) editor.selectLaunch.value = undefined;
    if (editor.showRoom.value === showRoom) editor.showRoom.value = undefined;
    if (editor.openLaunchEditor.value === openLaunchEditor)
      editor.openLaunchEditor.value = undefined;
  });

  return {
    launchRecovery,
    repairSavedLaunches,
    livePreview,
    pictureWalks,
    viewContexts,
    viewUsages,
    selectedRoom,
    rememberedLaunches,
    runSelectedLaunch,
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
  };
}
