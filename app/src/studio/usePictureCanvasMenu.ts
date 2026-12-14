import { computed, ref, shallowRef, watch, type Ref } from "vue";
import type { PlayHereTarget } from "../../../src/runtime/playHere.ts";
import type { LineHandle } from "../../../src/studio/editPoints.ts";
import { groupPart, type ItemRun } from "../../../src/studio/pictureDocument.ts";
import type { Point } from "../../../src/studio/shapes.ts";
import type { Viewport, ViewportPoint } from "../../../src/studio/viewport.ts";
import type { PanePress } from "./StudioCanvas.vue";
import type { CanvasMenuItem } from "./StudioCanvasMenu.vue";
import { isWalkTool, TOOL_KEYS, type StudioTool } from "./studioTools.ts";
import type { StudioLens } from "./studioView.ts";
import { lensItemLocks, type LensUnlocks } from "./studioLocks.ts";
import type { StudioNotice } from "./useStudioNotice.ts";

interface MenuEditing {
  readonly editableItems: Readonly<{ value: readonly unknown[] }>;
  readonly several: Readonly<{ value: boolean }>;
  readonly editable: Readonly<{ value: { readonly commandLines: readonly number[] } | undefined }>;
  readonly item: Readonly<{
    value: { readonly openLine: number; readonly closeLine: number } | undefined;
  }>;
  readonly grouped: Readonly<{ value: boolean }>;
  setMeta(patch: { label: string }): boolean;
  duplicate(): unknown;
  ungroup(): unknown;
  remove(): unknown;
  removePoint(line: number, pointIndex: number): boolean;
  combine(label: string): boolean;
  readonly between: Readonly<{ value: ItemRun }>;
}

export interface PictureCanvasMenuOptions {
  readonly stage: () => HTMLElement | null | undefined;
  readonly viewport: () => Pick<Viewport, "zoom" | "pixelAspect">;
  /** The keyboard cursor's cell, where the Menu key opens the menu. */
  readonly cursor: () => Point;
  readonly lens: () => StudioLens;
  readonly unlocks: () => LensUnlocks;
  readonly tool: () => StudioTool;
  /** The room that can play here; undefined or below 1 cannot. */
  readonly room: () => number | undefined;
  readonly documentLines: () => readonly string[];
  readonly selectionMask: () => Uint8Array | null;
  /** The selected line's handles when the canvas shows them: right-click hit tests. */
  readonly handles: () => readonly LineHandle[] | null;
  /** Every handle the selected item has, even when the canvas hides them. */
  readonly handleList: () => readonly LineHandle[];
  /** The single-row selection; changing it forgets the pressed point. */
  readonly selectedId: Ref<string | undefined>;
  readonly pressInput: (press: PanePress) => void;
  readonly editing: MenuEditing;
  readonly selection: {
    readonly selectedRow: Readonly<{ value: unknown | undefined }>;
    readonly selectedIds: Readonly<{ value: readonly string[] }>;
    readonly itemIds: Readonly<{ value: readonly string[] }>;
    pick(cell: ViewportPoint): void;
    selectItems(ids: readonly string[]): void;
  };
  readonly walker: {
    readonly start: Readonly<{ value: Point | null }>;
    readonly goal: Readonly<{ value: Point | null }>;
    readonly aim: { value: Point | null };
    readonly selectedDoorId: { value: string | null };
    setStart(cell: Point): void;
    walkTo(cell: Point): void;
  };
  /** The drawing tools' cursor, pointer or keyboard, for aiming a test walk. */
  readonly drawingCursor: () => Point | null | undefined;
  readonly setTool: (tool: StudioTool) => void;
  readonly inputShortcut: (key: string) => boolean;
  readonly actions: {
    keepFocus(): void;
    /** The walk tools' controls live in the Priority lens's Inspector. */
    showWalkTools(): void;
    playHere(target: PlayHereTarget): void;
    say(notice: StudioNotice | null): void;
  };
}

/**
 * The picture canvas's selection actions: docked in the options bar when they
 * fit and repeated in the context menu at the pointer, with Play here and the
 * Priority lens's test-walk actions beside them. Opening the menu at a handle
 * chooses that point; opening it off the selection with Select picks what lies
 * under the pointer first, exactly as a click would.
 */
export function usePictureCanvasMenu(options: PictureCanvasMenuOptions) {
  /** The canvas menu: at a cell, from a right-click or the Menu key. */
  const menu = shallowRef<{ at: { x: number; y: number }; cell: Point } | null>(null);
  const selectedPoint = shallowRef<LineHandle | null>(null);
  watch(options.selectedId, () => {
    selectedPoint.value = null;
  });
  /** The selection's priority picker in the options bar is open. */
  const priorityOpen = ref(false);
  /** The Select tool has something to act on: the selection's actions dock in the options bar. */
  const selectionBar = computed(
    () =>
      options.tool() === "select" &&
      options.selection.selectedRow.value !== undefined &&
      options.editing.editableItems.value.length > 0,
  );
  watch(selectionBar, (shown) => {
    if (!shown) priorityOpen.value = false;
  });

  /** Group: the dialog, and what lies between the selected items. */
  const combineOpen = ref(false);
  const combineGap = computed(() => options.editing.between.value);
  function groupSelection(name: string): void {
    if (options.editing.combine(name)) combineOpen.value = false;
  }
  /** The dialog's offer: select the items drawn between the chosen ones too. */
  function includeBetween(): void {
    const gap = combineGap.value;
    options.selection.selectItems([
      ...options.selection.itemIds.value,
      ...gap.between.map((item) => item.id),
    ]);
  }
  function openCombine(): void {
    if (options.editing.editableItems.value.length > 1) combineOpen.value = true;
    else if (options.editing.editableItems.value.length === 1)
      options.actions.say({ tone: "warn", text: "Select two items or more to group them." });
  }

  const itemLocks = computed(() => lensItemLocks(options.lens(), options.unlocks()));
  /** How many parts the selected item was grouped from here, when it was. */
  const groupParts = computed(() => {
    const target = options.editing.item.value;
    if (!target || !options.editing.grouped.value) return undefined;
    return options
      .documentLines()
      .slice(target.openLine, target.closeLine - 1)
      .filter((line) => {
        const part = groupPart(line);
        return part !== undefined && part !== "end";
      }).length;
  });
  /** What Details adds for the selection: an item's points, or priority for several. */
  const detailsMore = computed(() => {
    if (options.editing.several.value)
      return options.editing.editableItems.value.length > 1 ? "Priority" : "";
    return options.editing.editable.value && options.handleList().length > 0 ? "Points" : "";
  });
  /** Renames the one selected item, while it can be edited. */
  const rename = computed(() =>
    options.editing.editable.value && !options.editing.several.value
      ? (label: string) => options.editing.setMeta({ label })
      : undefined,
  );

  /** A walk tool in the Visual lens hands back to Select. */
  watch(options.lens, (next) => {
    if (next === "visual" && isWalkTool(options.tool())) options.setTool("select");
  });
  /** While the goal is chosen, the estimate follows the pointer or the keyboard cursor. */
  watch(options.drawingCursor, (cell) => {
    if (options.tool() === "walk" && options.walker.start.value && !options.walker.goal.value)
      options.walker.aim.value = cell ?? null;
  });
  /** Picking a picture item leaves the door editor, and picking a door leaves the item. */
  watch(
    () => options.selection.selectedIds.value.length,
    (count) => {
      if (count > 0) options.walker.selectedDoorId.value = null;
    },
  );
  watch(options.walker.selectedDoorId, (id) => {
    if (id !== null) options.selectedId.value = undefined;
  });
  /** A walk tool opens the Priority lens first, and the Inspector where its panel is. */
  function walkView(next: StudioTool): boolean {
    if (!isWalkTool(next)) return true;
    options.actions.showWalkTools();
    return true;
  }
  function pickTool(next: StudioTool): void {
    if (walkView(next)) options.setTool(next);
    options.actions.keepFocus();
  }
  /** A rail letter: T, D and E open the Priority lens first. */
  function toolKey(key: string): boolean {
    const next = TOOL_KEYS[key];
    if (next && next !== "probe" && !walkView(next)) return true;
    return options.inputShortcut(key);
  }

  /** The selection's actions, at the pointer: the same ones the options bar docks. */
  const selectionItems = computed<CanvasMenuItem[]>(() =>
    options.editing.editableItems.value.length === 0
      ? []
      : [
          { id: "duplicate", label: "Duplicate" },
          ...(options.editing.several.value ? [] : [{ id: "priority", label: "Priority…" }]),
          ...(selectedPoint.value ? [{ id: "delete-point", label: "Delete point" }] : []),
          {
            id: "delete",
            label:
              options.tool() === "line" ||
              (options.editing.editable.value?.commandLines.some((line) =>
                /^line|^polyline|^rel/.test(options.documentLines()[line - 1] ?? ""),
              ) ??
                false)
                ? "Delete line"
                : "Delete shape",
          },
        ],
  );
  const items = computed<CanvasMenuItem[]>(() => [
    ...selectionItems.value,
    {
      id: "play",
      label: "Play here",
      disabled: (options.room() ?? 0) < 1,
    },
    ...(options.lens() === "priority"
      ? [
          { id: "walk-from", label: "Start a test walk here" },
          { id: "walk-to", label: "Test walk to here", disabled: !options.walker.start.value },
        ]
      : []),
  ]);

  /** A right-click off the selection selects what is under it first, as a click would. */
  function open(cell: Point, at: { x: number; y: number }): void {
    const zoom = options.viewport().zoom;
    selectedPoint.value =
      options
        .handles()
        ?.find(
          (handle) =>
            Math.abs(handle.x - cell.x) * 2 <= 6 / zoom && Math.abs(handle.y - cell.y) <= 6 / zoom,
        ) ?? null;
    if (options.selectionMask()?.[cell.y * 160 + cell.x] !== 1 && options.tool() === "select")
      options.selection.pick(cell);
    menu.value = { cell, at };
  }

  /** The Menu key or Shift+F10 on the canvas: the menu at the keyboard cursor. */
  function openAtCursor(): void {
    const pane = options.stage()?.querySelector(".studio-pane:last-child");
    if (!pane) return;
    const box = pane.getBoundingClientRect();
    const cell = options.cursor();
    const { zoom, pixelAspect } = options.viewport();
    open(cell, {
      x: box.left + (cell.x + 1) * pixelAspect * zoom,
      y: box.top + (cell.y + 1) * zoom,
    });
  }

  /**
   * Play here: the shell plays from the spot, in this room or, from a walk that
   * went through a door, the room it ended in.
   */
  function playHere(at: Point | PlayHereTarget): void {
    const room = "room" in at ? at.room : (options.room() ?? 0);
    if (room < 1) {
      options.actions.say({
        tone: "warn",
        text: "This picture isn't shown by a room the game can enter.",
      });
      return;
    }
    options.actions.playHere({ room, x: at.x, y: at.y });
  }

  /** A canvas press remembers its handle for the menu and Delete, then reaches the tool. */
  function press(pressed: PanePress): void {
    selectedPoint.value = pressed.handle ?? null;
    options.pressInput(pressed);
  }

  function removePoint(): boolean {
    const point = selectedPoint.value;
    if (!point) return false;
    const done = options.editing.removePoint(point.line, point.index);
    if (done) {
      selectedPoint.value = null;
      options.actions.say({
        tone: "ok",
        text: options.editing.editable.value
          ? "Point deleted."
          : "Line deleted: it needed two points.",
      });
    }
    return true;
  }

  function close(): void {
    menu.value = null;
  }

  function pick(id: string): void {
    const cell = menu.value?.cell;
    close();
    options.actions.keepFocus();
    if (!cell) return;
    if (id === "duplicate") options.editing.duplicate();
    else if (id === "priority") priorityOpen.value = true;
    else if (id === "combine") openCombine();
    else if (id === "ungroup") options.editing.ungroup();
    else if (id === "delete-point") removePoint();
    else if (id === "delete") options.editing.remove();
    else if (id === "play") playHere(cell);
    else if (id === "walk-from") {
      pickTool("walk");
      options.walker.setStart(cell);
    } else if (id === "walk-to") {
      pickTool("walk");
      options.walker.walkTo(cell);
    }
  }

  return {
    menu,
    items,
    open,
    openAtCursor,
    close,
    pick,
    playHere,
    press,
    removePoint,
    priorityOpen,
    selectionBar,
    combineOpen,
    combineGap,
    groupSelection,
    includeBetween,
    openCombine,
    itemLocks,
    groupParts,
    detailsMore,
    rename,
    pickTool,
    toolKey,
  };
}
