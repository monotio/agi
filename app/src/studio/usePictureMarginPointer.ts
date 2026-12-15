import { computed, onScopeDispose, watch } from "vue";
import {
  itemHandles,
  nearestInsertion,
  type PointInsertion,
} from "../../../src/studio/editPoints.ts";
import { footprintMask, unionMask } from "../../../src/studio/editValidation.ts";
import { itemsInside } from "../../../src/studio/pictureQuery.ts";
import type { Point } from "../../../src/studio/shapes.ts";
import type { Viewport, ViewportPoint } from "../../../src/studio/viewport.ts";
import { pointerFrame } from "../ui/frameTask.ts";
import type { MaskPaths, PanePress } from "./StudioCanvas.vue";
import type { StudioTool } from "./studioTools.ts";
import { maskFillPath, maskOutlinePath, tickFor, type StudioLens } from "./studioView.ts";
import { useStudioDrag } from "./useStudioDrag.ts";
import type { StudioDocument } from "./useStudioDocument.ts";
import type { StudioDraft } from "./useStudioDraft.ts";
import type { StudioEditing } from "./useStudioEditing.ts";
import type { StudioSelection } from "./useStudioSelection.ts";

interface MarginInput {
  readonly altHeld: { value: boolean };
  readonly pointer: {
    press(press: PanePress): void;
    drag(press: PanePress): void;
    release(press: PanePress): void;
    abort(): void;
  };
}

export interface PictureMarginPointerOptions {
  /** The focusable stage whose margin surrounds the first picture pane. */
  readonly stage: () => HTMLElement | null | undefined;
  readonly viewport: () => Pick<Viewport, "pixelAspect" | "zoom">;
  readonly tool: () => StudioTool;
  readonly panning: () => boolean;
  readonly input: () => MarginInput;
  readonly readOnly: () => boolean;
  /** The canvas selection drag interrupted when the editor becomes read-only. */
  readonly interrupt?: (() => void) | undefined;
  readonly frame?: ((callback: FrameRequestCallback) => number) | undefined;
  readonly cancelFrame?: ((handle: number) => void) | undefined;
}

/**
 * Pointer input that starts in the margin around the picture. The stage owns
 * capture, moves apply the latest position once per animation frame, and a
 * cancelled or abandoned gesture aborts the input it started.
 */
export function usePictureMarginPointer(options: PictureMarginPointerOptions) {
  const gesture = pointerFrame(
    () => options.input().pointer.abort(),
    options.frame,
    options.cancelFrame,
  );

  const cellOf = (event: PointerEvent): ViewportPoint | undefined => {
    const pane = options.stage()?.querySelector(".studio-pane");
    if (!pane) return undefined;
    const rect = pane.getBoundingClientRect();
    const { pixelAspect, zoom } = options.viewport();
    return {
      x: Math.floor((event.clientX - rect.left) / (pixelAspect * zoom)),
      y: Math.floor((event.clientY - rect.top) / zoom),
    };
  };
  const pressOf = (event: PointerEvent, cell: ViewportPoint): PanePress => ({
    event,
    cell,
    handle: undefined,
  });

  function down(event: PointerEvent): void {
    if (event.button !== 0) return;
    if ((event.target as Element | null)?.closest(".studio-pane")) return;
    if (options.tool() !== "select" && !options.panning()) return;
    const target = event.currentTarget as HTMLElement;
    const box = target.getBoundingClientRect();
    // A press on the stage's own scrollbars scrolls it.
    if (
      event.clientX - box.left >= target.clientLeft + target.clientWidth ||
      event.clientY - box.top >= target.clientTop + target.clientHeight
    )
      return;
    const cell = cellOf(event);
    if (!cell || !gesture.begin(event)) return;
    options.input().pointer.press(pressOf(event, cell));
  }

  function move(event: PointerEvent): void {
    options.input().altHeld.value = event.altKey;
    gesture.schedule(event, () => {
      const cell = cellOf(event);
      if (cell) options.input().pointer.drag(pressOf(event, cell));
    });
  }

  function up(event: PointerEvent): void {
    if (!gesture.finish(event)) return;
    const cell = cellOf(event);
    if (cell) options.input().pointer.release(pressOf(event, cell));
    else options.input().pointer.abort();
  }

  function lost(event: PointerEvent): void {
    gesture.cancel(event);
  }

  function abort(): void {
    gesture.cancel();
  }

  watch(
    options.readOnly,
    (paused) => {
      if (!paused) return;
      options.interrupt?.();
      abort();
    },
    { flush: "sync" },
  );
  onScopeDispose(abort);

  return { down, move, up, lost, abort };
}

interface CanvasInput extends MarginInput {
  readonly cell: { value: Point };
  readonly spoken: { value: string };
}

export interface PictureCanvasInputOptions {
  readonly draft: StudioDraft;
  readonly doc: StudioDocument;
  readonly selection: StudioSelection;
  readonly editing: StudioEditing;
  readonly lens: () => StudioLens;
  readonly stage: () => HTMLElement | null | undefined;
  readonly viewport: () => Pick<Viewport, "pixelAspect" | "zoom">;
  readonly tool: () => StudioTool;
  readonly panning: () => boolean;
  readonly input: () => CanvasInput;
  readonly readOnly: () => boolean;
  readonly frame?: ((callback: FrameRequestCallback) => number) | undefined;
  readonly cancelFrame?: ((handle: number) => void) | undefined;
}

/** More points than this and the item shows no handles (the inspector still lists them). */
const MAX_HANDLES = 160;
/** How near its line, in CSS pixels, an Alt+click adds a point. */
const INSERT_REACH = 12;
/** The tools whose hover on the picture lights up the item under the pointer. */
const HOVER_TOOLS: readonly StudioTool[] = ["select", "point", "fill"];

/**
 * Direct manipulation on the picture canvas: selection hit tests and boxes,
 * item and point drags, insertion marks, and the margin gesture that feeds
 * them. The keyboard cursor uses the same insertion geometry, so pointer and
 * keys add and move the same points.
 */
export function usePictureCanvasInput(options: PictureCanvasInputOptions) {
  const { draft, doc, selection, editing } = options;
  const editableId = computed(() => editing.editable.value?.id);
  const editableIds = computed(() =>
    editing.several.value ? editing.editableItems.value.map((item) => item.id) : [],
  );
  const midOrder = computed(() => doc.playhead.value < doc.total.value);
  /**
   * While new shapes draw earlier, the canvas shows the picture only up to the
   * marker: a row drawn after it is not on the canvas, so it wears no marks.
   */
  const onCanvas = (id: string): boolean =>
    !midOrder.value ||
    ([...doc.model.value.rows, ...doc.model.value.folds]
      .find((row) => row.id === id)
      ?.entries.every((k) => k < doc.playhead.value) ??
      false);
  /**
   * The selection's cells on the canvas, on both planes in every lens (a move
   * takes an item's art, priority and walk lines along); while a drag previews,
   * the moving items' footprints. Unassigned lines show under the lens.
   */
  const selectionMask = computed(() => {
    const ids = selection.selectedIds.value.filter(onCanvas);
    if (ids.length === 0) return null;
    const preview = draft.preview.value;
    const moving = editableId.value !== undefined ? [editableId.value] : editableIds.value;
    if (preview && moving.length > 0)
      return unionMask(...moving.map((id) => footprintMask(preview.compiled, id, "both")));
    const items = selection.itemIds.value.filter(onCanvas);
    if (items.length === 0) return doc.rowMask(ids[0]!, options.lens());
    return unionMask(
      ...items.flatMap((id) => [doc.maskFor(id, "visual"), doc.maskFor(id, "priority")]),
    );
  });
  /** Whether `cell` shows the selection. */
  const onSelection = ({ x, y }: ViewportPoint): boolean =>
    x >= 0 && x < 160 && y >= 0 && y < 168 && selectionMask.value?.[y * 160 + x] === 1;

  /** Where an Alt+click at `cell` adds a point to item `id`'s line: within reach of it only. */
  function insertionNear(id: string, cell: Point): PointInsertion | undefined {
    const viewport = options.viewport();
    const insertion = nearestInsertion(draft.document.value, id, cell, viewport.pixelAspect);
    return insertion && insertion.distance * viewport.zoom <= INSERT_REACH ? insertion : undefined;
  }

  /**
   * A selection box let go: the items wholly inside it, on every plane they
   * draw, become the selection, or with Shift join it. A box that catches
   * nothing clears a plain selection and says so.
   */
  function selectInside(
    box: { x1: number; y1: number; x2: number; y2: number },
    add: boolean,
  ): void {
    const caught = itemsInside(doc.view.value, doc.model.value.document, box);
    selection.selectItems(add ? [...selection.itemIds.value, ...caught] : caught);
    const count = selection.itemIds.value.length;
    if (caught.length === 0)
      editing.say({ tone: "ok", text: "No item lies wholly inside the box." });
    options.input().spoken.value =
      caught.length === 0
        ? "No item lies wholly inside the box"
        : `${count} ${count === 1 ? "item" : "items"} selected`;
  }

  const drag = useStudioDrag({
    draft,
    editableId: () => editableId.value,
    editableIds: () => editableIds.value,
    extend: (cell) => selection.pick(cell, true),
    marquee: selectInside,
    pick: selection.pick,
    clear: () => selection.selectItems([]),
    onSelection,
    labelOf: (id) => editing.item.value?.label ?? id,
    report: editing.report,
    moved: editing.carried,
    movesItems: () => options.tool() !== "point",
    insertAt: insertionNear,
  });

  /** The move cursor: over the selection's pixels with Select, and while it is dragged. */
  const movable = computed(() => {
    if (options.tool() !== "select" || editing.editableItems.value.length === 0) return false;
    const cell = selection.canvasCell.value;
    return drag.dragging.value || (cell !== undefined && onSelection(cell));
  });

  const handleList = computed(() => {
    const id = editableId.value;
    return id === undefined
      ? []
      : itemHandles(draft.preview.value?.document ?? draft.document.value, id);
  });
  /** The selected item's point handles: the Point tool's alone, as Select moves whole items. */
  const handles = computed(() => {
    if (handleList.value.length === 0 || handleList.value.length > MAX_HANDLES) return null;
    if (editableId.value === undefined || !onCanvas(editableId.value)) return null;
    if (options.tool() === "point") return handleList.value;
    // A fill's seed drags under Select too; a mixed item's handles are the Point tool's.
    if (options.tool() === "select" && handleList.value.every((handle) => handle.kind === "seed"))
      return handleList.value;
    return null;
  });
  const pathsOf = (mask: Uint8Array | null): MaskPaths | null =>
    mask && { fill: maskFillPath(mask), outline: maskOutlinePath(mask) };
  /**
   * The hovered item's pixels: an Items row's always, the picture's own only
   * under the tools that act on a whole item (Select, Points, and Fill, which
   * recolours what painted a coloured spot). A drawing tool lights nothing up.
   */
  const hoverPaths = computed(() => {
    const id = selection.hoveredId.value;
    if (drag.dragging.value || id === undefined || midOrder.value) return null;
    if (selection.listHover.value === undefined && !HOVER_TOOLS.includes(options.tool()))
      return null;
    return pathsOf(doc.rowMask(id, options.lens()));
  });
  /**
   * The selection's drawing is fills only: the canvas tints the flooded area
   * and shows its fill point, not an outline that reads as a drawn line.
   */
  const selectedFill = computed(() => {
    const row = selection.selectedRow.value;
    if (!row || selection.selectedIds.value.length !== 1) return false;
    const drawing = row.entries
      .map((k) => doc.model.value.timeline[k]!)
      .filter((entry) => tickFor(entry).kind !== "state");
    return drawing.length > 0 && drawing.every((entry) => tickFor(entry).kind === "fill");
  });
  const selectionPaths = computed(() => {
    const paths = pathsOf(selectionMask.value);
    return paths && selectedFill.value ? { fill: paths.fill, outline: "" } : paths;
  });
  const flashPaths = computed(() => pathsOf(editing.flash.value));

  /** Alt held over the selected line with Select or Point: the "+" where a click adds a point. */
  const insertMark = computed(() => {
    const id = editableId.value;
    const cell = selection.canvasCell.value;
    if (
      !options.input().altHeld.value ||
      id === undefined ||
      cell === undefined ||
      drag.dragging.value
    )
      return null;
    if (options.tool() !== "select" && options.tool() !== "point") return null;
    return insertionNear(id, cell) ?? null;
  });
  /** Insert: add a point to the selected line where the cursor is nearest it. */
  function insertPointAtCursor(): boolean {
    const id = editableId.value;
    if (id === undefined || (options.tool() !== "select" && options.tool() !== "point"))
      return false;
    const at = nearestInsertion(draft.document.value, id, options.input().cell.value);
    if (!at) {
      editing.say({ tone: "warn", text: "This item has no line to add a point to." });
      return true;
    }
    if (editing.insertPoint(at.line, at.pointIndex, at.x, at.y))
      options.input().spoken.value = `Point added at x ${at.x} y ${at.y}`;
    return true;
  }

  const margin = usePictureMarginPointer({
    stage: options.stage,
    viewport: options.viewport,
    tool: options.tool,
    panning: options.panning,
    input: options.input,
    readOnly: options.readOnly,
    interrupt: drag.abort,
    frame: options.frame,
    cancelFrame: options.cancelFrame,
  });

  return {
    drag,
    margin,
    selectionMask,
    movable,
    hoverPaths,
    selectionPaths,
    flashPaths,
    handleList,
    handles,
    insertMark,
    insertPointAtCursor,
  };
}
