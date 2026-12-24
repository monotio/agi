import { computed, ref, watch, type Ref } from "vue";
import type { PicturePlane, TimelineEntry } from "../../../src/studio/pictureQuery.ts";
import type { StudioEditing } from "./useStudioEditing.ts";
import { isDrawingTool, type CurrentValues, type StudioTool } from "./studioTools.ts";
import { tickFor, type StudioLens } from "./studioView.ts";

export type PaletteAction = "draw" | "recolour";
export interface PaletteValues {
  readonly visual: number | null | undefined;
  readonly priority: number | null | "band" | undefined;
}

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
  function choose(patch: Partial<CurrentValues>): void {
    if (options.frozen()) return;
    if (context.value.action === "draw") {
      options.setValues(patch);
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
