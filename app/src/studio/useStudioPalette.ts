import { computed, ref, watch, type Ref } from "vue";
import { EGA_COLOUR_NAMES } from "../../../src/studio/itemGroups.ts";
import type { PicturePlane, TimelineEntry } from "../../../src/studio/pictureQuery.ts";
import type { StudioEditing } from "./useStudioEditing.ts";
import { isDrawingTool, type CurrentValues, type StudioTool } from "./studioTools.ts";
import { tickFor, type StudioLens } from "./studioView.ts";
import type { StudioNotice } from "./useStudioNotice.ts";

export type PaletteAction = "draw" | "recolour";
export interface PaletteValues {
  readonly visual: number | null | undefined;
  readonly priority: number | null | "band" | undefined;
}

const SHAPE_WORDS: Partial<Record<StudioTool, string>> = {
  line: "line",
  rect: "rectangle",
  polygon: "polygon",
  fill: "fill",
};

/** A colour recolours the selection. Without one, or while drawing or picking, new shapes take it. */
export function paletteContext(tool: StudioTool, lens: StudioLens, selected: boolean) {
  const action: PaletteAction =
    selected && !isDrawingTool(tool) && tool !== "pipette" ? "recolour" : "draw";
  return { action, lens };
}
export function useStudioPalette(options: {
  tool: Ref<StudioTool>;
  lens: Ref<StudioLens>;
  selected: () => boolean;
  timeline: () => readonly TimelineEntry[];
  editing: StudioEditing;
  current: Ref<CurrentValues>;
  setValues: (patch: Partial<CurrentValues>) => void;
  /** A shape is being drawn right now, and takes the colour picked. */
  busy: () => boolean;
  /** The selected shape is one that the tool in hand drew. */
  drew: () => boolean;
  frozen: () => boolean;
}) {
  /** The plane the colour row offers: the lens's own until the other swatch is pressed. */
  const plane = ref<PicturePlane>(options.lens.value);
  watch(options.lens, (lens) => (plane.value = lens));
  const context = computed(() =>
    paletteContext(options.tool.value, options.lens.value, options.selected()),
  );
  function drawn(itemId: string, plane: "visual" | "priority"): number[] {
    return options
      .timeline()
      .filter((entry) => entry.itemId === itemId && tickFor(entry).kind !== "state")
      .map((entry) => entry[plane])
      .filter((value): value is number => value !== null);
  }
  function single(plane: "visual" | "priority"): number | null | undefined {
    const values = new Set(options.editing.targets.value.flatMap((item) => drawn(item.id, plane)));
    return values.size === 0 ? null : values.size === 1 ? [...values][0] : undefined;
  }
  const values = computed<PaletteValues>(() =>
    context.value.action === "recolour"
      ? { visual: single("visual"), priority: single("priority") }
      : options.current.value,
  );
  /**
   * The shape just drawn stays selected with its tool in hand, and a colour is
   * then for the next one. Say so until that one begins, or another tool or
   * lens is chosen; the tool's own hint returns then.
   */
  let nextShape: StudioNotice | undefined;
  function sayNextShape(value: Exclude<PaletteValues["visual" | "priority"], undefined>): void {
    const takes =
      value === null
        ? `draws no ${plane.value === "visual" ? "colour" : "priority"}`
        : value === "band"
          ? "gets its priority by height"
          : plane.value === "visual"
            ? `is ${EGA_COLOUR_NAMES[value]}`
            : `has priority ${value}`;
    nextShape = {
      tone: "ok",
      text: `Your next ${SHAPE_WORDS[options.tool.value] ?? "shape"} ${takes}. Press Select to change the one you drew.`,
    };
    options.editing.say(nextShape);
  }
  watch([options.busy, options.tool, options.lens], () => {
    if (nextShape && options.editing.notice.value === nextShape) options.editing.say(null);
  });
  const drawsNext = () => isDrawingTool(options.tool.value) && !options.busy();
  function choose(patch: Partial<CurrentValues>): void {
    if (options.frozen()) return;
    if (context.value.action === "draw") {
      options.setValues(patch);
      const value = patch[plane.value];
      if (value !== undefined && options.drew() && drawsNext()) sayNextShape(value);
      return;
    }
    if (options.editing.targets.value.length === 0) {
      options.editing.say({ tone: "warn", text: "Select a shape in Items to recolour it." });
      return;
    }
    const value = patch[plane.value];
    if (value === undefined || value === "band") return;
    const missing = options.editing.targets.value.find(
      (item) => drawn(item.id, plane.value).length === 0,
    );
    // One shape takes its first colour or priority here, so Off can be taken back too.
    if (missing && value !== null && options.editing.targets.value.length > 1) {
      const lacks = plane.value === "visual" ? "colour" : "priority";
      options.editing.say({
        tone: "warn",
        text: `${options.editing.name(missing)} has no ${lacks} yet. Select it alone to give it one.`,
      });
      return;
    }
    options.editing.setColour(plane.value, value);
  }
  return { context, plane, values, choose };
}
