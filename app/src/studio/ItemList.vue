<script setup lang="ts">
import { computed, nextTick, ref, useId, useTemplateRef, watch } from "vue";
import ActionMenu from "../ui/ActionMenu.vue";
import UiButton from "../ui/UiButton.vue";
import { VOCABULARY } from "../../../src/vocabulary.ts";
import UiExplain from "../ui/UiExplain.vue";
import UiIcon from "../ui/UiIcon.vue";
import UiPanel from "../ui/UiPanel.vue";
import { explain } from "./studioTerms.ts";
import { keyLabel } from "../ui/keyLabel.ts";
import { CONTROL_VALUES, labelParts, LENS_NAMES, type LabelParts } from "./studioView.ts";
import type { ItemBranch, ItemGroupRow, ItemRow, ItemSectionRow } from "./useStudioDocument.ts";

/**
 * The Items panel: a tree of items in draw order (automatic groups of
 * consecutive look-alike items, then their members; a long list first folds
 * into draw-order sections), then the loose steps under Loose. Arrow keys
 * move a cursor that also hovers (so the canvas highlights it), Right and Left
 * open and close a section or group, Enter selects; Shift+click or
 * Shift+Enter adds a row's items to the selection or takes them away, and a
 * group row selects all its members. The filter narrows to a
 * flat list of matching items, and Draw order lists every item flat in the
 * order it draws. A label too long for the column ellipsizes in
 * its middle, so the numbers that tell rows apart stay (studioView.ts
 * `labelParts`); the whole label is its tooltip. A row's menu, at its right
 * end on the hovered, cursor and selected rows, offers Insert here, which
 * makes new shapes draw before it; while they do, a marker row
 * stands at that place and the rows drawn after it dim. The footer counts
 * the items and, with two or more selected, offers Group.
 */
const {
  branches,
  sections,
  matches,
  loose,
  hoveredId,
  selectedIds,
  quietTag = undefined,
  groupable = false,
  insertAt = null,
  movable = undefined,
} = defineProps<{
  branches: readonly ItemBranch[];
  /** Draw-order sections over `branches`; empty for a short list. */
  sections: readonly ItemSectionRow[];
  /** Items matching the filter, flat; null while the filter is empty. */
  matches: readonly ItemRow[] | null;
  /** The Unassigned row, when there are loose lines (and it matches the filter). */
  loose: ItemRow | undefined;
  hoveredId: string | undefined;
  /** The selected rows: one item or group, or several items. */
  selectedIds: readonly string[];
  /** A tag that says nothing in this lens (`art` in the Visual lens): rows leave it out. */
  quietTag?: string | undefined;
  /** Two items or more are selected and may be grouped. */
  groupable?: boolean;
  /** The step new shapes draw before, or null when they draw last. */
  insertAt?: number | null;
  /** Whether a row is a picture item a drag may reorder; absent, no rows drag. */
  movable?: ((id: string) => boolean) | undefined;
}>();
/** `extend`: Shift was held, so the row's items join the selection or leave it. */
const emit = defineEmits<{
  hover: [id: string | undefined];
  select: [id: string, extend: boolean];
  group: [];
  /** New shapes should draw before this row. */
  insert: [id: string];
  /** A dropped item: it goes before `target`, or after it. */
  move: [id: string, target: string, edge: "before" | "after"];
}>();
const filter = defineModel<string>("filter", { required: true });
/** List every item flat, in draw order, instead of in groups and sections. */
const drawOrder = defineModel<boolean>("drawOrder", { required: true });

/** Above this many items, groups start closed. Sections always do. */
const OPEN_UP_TO = 40;

interface Entry {
  row: ItemRow;
  level: 1 | 2 | 3;
  /** Set on a section's or group's own row: the rows it folds. */
  fold?: ItemGroupRow;
  /** Set on a section's own row. */
  section?: ItemSectionRow;
  /** The section or group the row sits in. */
  parent?: string;
}

const listId = useId();
const list = useTemplateRef("list");
const cursor = ref<string>();
/** The row whose menu was opened last: it stays while the pointer moves on to the menu. */
const menuRow = ref<string>();
const itemTotal = computed(() => branches.reduce((n, branch) => n + branch.rows.length, 0));
const folds = computed(() => [...sections, ...branches.flatMap((branch) => branch.group ?? [])]);
const expanded = ref(new Set<string>());
/** The section or group each item and group sits in. */
const parentOf = computed(() => {
  const parent = new Map<string, string>();
  for (const section of sections)
    for (const { group, rows } of section.branches) parent.set(group?.id ?? rows[0].id, section.id);
  for (const { group } of branches)
    if (group) for (const id of group.members) parent.set(id, group.id);
  return parent;
});
/** The sections and groups holding `id`, innermost first. */
function ancestors(id: string): string[] {
  const out: string[] = [];
  for (let up = parentOf.value.get(id); up !== undefined; up = parentOf.value.get(up)) out.push(up);
  return out;
}

watch(
  () => [branches, sections],
  () => {
    const open = sections.length === 0 && itemTotal.value <= OPEN_UP_TO;
    expanded.value = new Set(open ? folds.value.map((fold) => fold.id) : []);
  },
  { immediate: true },
);

function branchEntries(
  list: readonly ItemBranch[],
  level: 1 | 2,
  parent: string | undefined,
): Entry[] {
  const at = (entry: Entry): Entry => (parent === undefined ? entry : { ...entry, parent });
  return list.flatMap(({ group, rows }): Entry[] =>
    group === null
      ? [at({ row: rows[0], level })]
      : [
          at({ row: group, level, fold: group }),
          ...(expanded.value.has(group.id)
            ? rows.map((row): Entry => ({ row, level: level === 1 ? 2 : 3, parent: group.id }))
            : []),
        ],
  );
}
const entries = computed<(Entry & { label: LabelParts })[]>(() => {
  const out: Entry[] =
    matches !== null
      ? matches.map((row) => ({ row, level: 1 }))
      : drawOrder.value
        ? branches.flatMap(({ rows }) => rows.map((row): Entry => ({ row, level: 1 })))
        : sections.length === 0
          ? branchEntries(branches, 1, undefined)
          : sections.flatMap((section): Entry[] => [
              { row: section, level: 1, fold: section, section },
              ...(expanded.value.has(section.id)
                ? branchEntries(section.branches, 2, section.id)
                : []),
            ]);
  if (loose) out.push({ row: loose, level: 1 });
  return out.map((entry) => ({
    ...entry,
    label: labelParts(entry.row === loose ? "Loose steps" : entry.row.display),
  }));
});
const allOpen = computed(() => folds.value.every((fold) => expanded.value.has(fold.id)));
/** A row that draws, after the place new shapes go: it dims while they draw earlier. */
const later = (entry: Entry): boolean =>
  insertAt !== null &&
  entry.row !== loose &&
  entry.row.entries.length > 0 &&
  entry.row.entries[0]! >= insertAt;
/** The row the "New shapes go here" marker stands above, while shapes draw earlier. */
const markerBefore = computed(() => entries.value.find(later)?.row.id);

const optionId = (id: string): string => `${listId}-${id.replace(/[^a-z0-9_-]/g, "_")}`;

function setOpen(ids: readonly string[], open: boolean): void {
  const next = new Set(expanded.value);
  for (const id of ids) {
    if (open) next.add(id);
    else next.delete(id);
  }
  expanded.value = next;
}
function toggleAll(): void {
  expanded.value = new Set(allOpen.value ? [] : folds.value.map((fold) => fold.id));
}

/** The row shown for `id`: the row itself, or the outermost closed section or group holding it. */
function shownFor(id: string | undefined): string | undefined {
  if (id === undefined || matches !== null) return id;
  return ancestors(id).findLast((up) => !expanded.value.has(up)) ?? id;
}
function reveal(id: string | undefined): void {
  const shown = shownFor(id);
  if (shown === undefined) return;
  void nextTick(() => {
    const view = list.value;
    const row = view?.querySelector<HTMLElement>(`#${CSS.escape(optionId(shown))}`);
    if (!view || !row) return;
    // Scroll only this list: scrollIntoView would also scroll outer
    // containers (the whole studio when it overflows), moving the canvas.
    const rowBox = row.getBoundingClientRect();
    const viewBox = view.getBoundingClientRect();
    if (rowBox.top < viewBox.top) view.scrollTop += rowBox.top - viewBox.top;
    else if (rowBox.bottom > viewBox.bottom) view.scrollTop += rowBox.bottom - viewBox.bottom;
  });
}
watch(
  () => hoveredId,
  (id) => {
    if (id !== cursor.value) reveal(id);
  },
);
// A canvas click or an arrow step selects the finest item: open its section and group.
watch(
  () => selectedIds.at(-1),
  (id) => {
    if (id !== undefined && matches === null) setOpen(ancestors(id), true);
    reveal(id);
  },
);

const isHover = (entry: Entry): boolean =>
  entry.row.id === hoveredId || (entry.fold !== undefined && shownFor(hoveredId) === entry.row.id);

function moveTo(index: number): void {
  const rows = entries.value;
  if (rows.length === 0) return;
  cursor.value = rows[Math.min(rows.length - 1, Math.max(0, index))]!.row.id;
  emit("hover", cursor.value);
  reveal(cursor.value);
}
function onKeydown(event: KeyboardEvent): void {
  const rows = entries.value;
  const from = rows.findIndex((entry) => entry.row.id === (cursor.value ?? selectedIds.at(-1)));
  const at = rows[from];
  if (event.key === "ArrowDown") moveTo(from < 0 ? 0 : from + 1);
  else if (event.key === "ArrowUp") moveTo(from < 0 ? rows.length - 1 : from - 1);
  else if (event.key === "Home") moveTo(0);
  else if (event.key === "End") moveTo(rows.length - 1);
  else if (event.key === "ArrowRight" && at?.fold) {
    if (expanded.value.has(at.fold.id)) moveTo(from + 1);
    else setOpen([at.fold.id], true);
  } else if (event.key === "ArrowLeft" && at?.fold && expanded.value.has(at.fold.id)) {
    setOpen([at.fold.id], false);
  } else if (event.key === "ArrowLeft" && at?.parent !== undefined) {
    const parent = at.parent;
    moveTo(rows.findIndex((entry) => entry.row.id === parent));
  } else if ((event.key === "Enter" || event.key === " ") && cursor.value !== undefined)
    emit("select", cursor.value, event.shiftKey);
  else return;
  event.preventDefault();
}
function onBlur(): void {
  cursor.value = undefined;
  emit("hover", undefined);
}
function onFilterKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape" && filter.value !== "") {
    filter.value = "";
    event.preventDefault();
  }
}

/** A drag in the list reorders items: `dragRow` moves, `dropAt` shows where it lands. */
const dragRow = ref<string>();
const dropAt = ref<{ id: string; edge: "before" | "after" }>();
/** Item rows drag while the list is in draw order (not filtered flat, not the loose steps). */
const canDrag = (entry: Entry): boolean =>
  matches === null && entry.fold === undefined && entry.row !== loose && movable !== undefined
    ? movable(entry.row.id)
    : false;
const dropsOn = (entry: Entry): boolean => canDrag(entry) && dragRow.value !== entry.row.id;

function onDragStart(entry: Entry, event: DragEvent): void {
  if (!canDrag(entry)) {
    event.preventDefault();
    return;
  }
  dragRow.value = entry.row.id;
  event.dataTransfer!.effectAllowed = "move";
  event.dataTransfer!.setData("text/plain", entry.row.id);
}
function onDragOver(entry: Entry, event: DragEvent): void {
  if (dragRow.value === undefined || !dropsOn(entry)) return;
  event.preventDefault();
  event.dataTransfer!.dropEffect = "move";
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  dropAt.value = {
    id: entry.row.id,
    edge: event.clientY - rect.top < rect.height / 2 ? "before" : "after",
  };
}
function onDragLeave(entry: Entry): void {
  if (dropAt.value?.id === entry.row.id) dropAt.value = undefined;
}
function onDragEnd(): void {
  dragRow.value = undefined;
  dropAt.value = undefined;
}
function onDrop(entry: Entry, event: DragEvent): void {
  if (dragRow.value !== undefined && dropAt.value) {
    event.preventDefault();
    emit("move", dragRow.value, dropAt.value.id, dropAt.value.edge);
  }
  onDragEnd();
}
</script>

<template>
  <!-- The tab above the list already names it, so its two buttons have the row. -->
  <UiPanel aria-label="Items" flush class="item-list">
    <template #actions>
      <span class="item-list__meta"
        ><UiButton
          variant="ghost"
          size="sm"
          :aria-pressed="drawOrder"
          data-testid="scene-draw-order"
          @click="drawOrder = !drawOrder"
          >Draw order</UiButton
        >
        <UiExplain v-bind="explain('order')"
      /></span>
      <UiButton
        v-if="folds.length > 0 && matches === null && !drawOrder"
        variant="ghost"
        size="sm"
        class="item-list__all"
        data-testid="scene-toggle-groups"
        @click="toggleAll"
      >
        {{ allOpen ? "Collapse all" : "Expand all" }}
      </UiButton>
    </template>
    <div class="item-list__filter">
      <UiIcon name="search" :size="14" />
      <input
        v-model="filter"
        type="search"
        class="item-list__input"
        placeholder="Filter"
        aria-label="Filter items"
        @keydown="onFilterKeydown"
      />
    </div>
    <ul
      :id="listId"
      ref="list"
      class="item-list__rows"
      role="tree"
      aria-label="Items in draw order"
      aria-multiselectable="true"
      tabindex="0"
      :aria-activedescendant="cursor === undefined ? undefined : optionId(cursor)"
      @keydown="onKeydown"
      @blur="onBlur"
      @pointerleave="emit('hover', undefined)"
    >
      <template v-for="entry in entries" :key="entry.row.id">
        <li v-if="entry.row === loose" class="item-list__heading" role="presentation">
          <span>Loose</span><UiExplain v-bind="explain('loose')" />
        </li>
        <li
          v-if="entry.row.id === markerBefore"
          class="item-list__marker"
          role="presentation"
          data-testid="scene-insert-marker"
        >
          <UiIcon name="arrow-right" :size="12" />New shapes go here
        </li>
        <li
          :id="optionId(entry.row.id)"
          class="item-list__row"
          :class="{
            'is-group': entry.fold,
            'is-hover': isHover(entry),
            'is-cursor': entry.row.id === cursor,
            'is-dim': entry.row.entries.length === 0,
            'is-later': later(entry),
            'is-dragged': entry.row.id === dragRow,
            'is-drop-before': dropAt?.id === entry.row.id && dropAt.edge === 'before',
            'is-drop-after': dropAt?.id === entry.row.id && dropAt.edge === 'after',
          }"
          role="treeitem"
          :aria-level="entry.level"
          :aria-expanded="entry.fold ? expanded.has(entry.fold.id) : undefined"
          :aria-selected="
            selectedIds.includes(entry.row.id) ||
            (entry.parent !== undefined && selectedIds.includes(entry.parent))
          "
          :data-row="entry.row.id"
          :draggable="canDrag(entry)"
          @dragstart="onDragStart(entry, $event)"
          @dragover="onDragOver(entry, $event)"
          @dragleave="onDragLeave(entry)"
          @drop="onDrop(entry, $event)"
          @dragend="onDragEnd"
          @pointerenter="emit('hover', entry.row.id)"
          @click="emit('select', entry.row.id, $event.shiftKey)"
        >
          <span
            v-if="entry.fold"
            class="item-list__twisty"
            data-role="twisty"
            aria-hidden="true"
            @click.stop="setOpen([entry.fold.id], !expanded.has(entry.fold.id))"
            ><UiIcon
              :name="expanded.has(entry.fold.id) ? 'chevron-down' : 'chevron-right'"
              :size="12"
          /></span>
          <i
            v-if="!entry.section"
            class="item-list__swatch"
            :class="{ 'is-empty': entry.row.swatch === null }"
            :style="
              entry.row.swatch === null
                ? undefined
                : { background: `var(--agi-${entry.row.swatch})` }
            "
            aria-hidden="true"
          ></i>
          <span class="item-list__label" :title="entry.label.full"
            ><span class="item-list__head">{{ entry.label.head }}</span
            ><span class="item-list__tail">{{ entry.label.tail }}</span></span
          >
          <span v-if="entry.section" class="item-list__swatches" data-role="section-swatches">
            <i
              v-for="colour in entry.section.swatches"
              :key="colour"
              :style="{ background: `var(--agi-${colour})` }"
              aria-hidden="true"
            ></i>
          </span>
          <span v-else-if="(entry.row.lenses?.length ?? 0) > 1" class="item-list__lenses">
            <span
              v-for="lens in entry.row.lenses"
              :key="lens"
              role="img"
              :aria-label="LENS_NAMES[lens].label"
              :title="`${LENS_NAMES[lens].label}: ${LENS_NAMES[lens].help}`"
              ><UiIcon
                :name="lens === 'visual' ? 'eye' : lens === 'priority' ? 'layers' : 'footprints'"
                :size="12"
            /></span>
          </span>
          <span
            v-else-if="entry.row.kind === 'walk' && entry.row.tag !== quietTag"
            class="item-list__tag"
            :title="
              CONTROL_VALUES.find((control) => control.name === entry.row.tag)?.help ??
              VOCABULARY.walk.help
            "
            >{{ entry.row.tag }}</span
          >
          <span
            class="item-list__count"
            :title="`${entry.row.entries.length} ${entry.row.entries.length === 1 ? 'step' : 'steps'}`"
            >{{ entry.row.entries.length }}</span
          >
          <span v-if="entry.row.locked" class="item-list__lock" title="Locked item"
            ><UiIcon name="lock" :size="12"
          /></span>
          <span
            v-if="entry.row !== loose && entry.row.entries.length > 0"
            class="item-list__more"
            @click.stop="menuRow = entry.row.id"
            @keydown.stop
          >
            <ActionMenu
              v-if="
                entry.row.id === menuRow ||
                entry.row.id === cursor ||
                isHover(entry) ||
                selectedIds.includes(entry.row.id)
              "
              label="More actions"
              test-id="row-more"
              icon-only
              icon="ellipsis"
              size="sm"
            >
              <button
                type="button"
                role="menuitem"
                data-testid="row-insert"
                :title="`New shapes draw before ${entry.label.full}`"
                @click="emit('insert', entry.row.id)"
              >
                Insert here
              </button>
            </ActionMenu>
          </span>
        </li>
      </template>
      <li v-if="entries.length === 0" class="item-list__empty" role="presentation">
        {{ filter ? `No items match “${filter}”.` : "Nothing drawn yet." }}
      </li>
    </ul>
    <template #footer>
      <div class="item-list__footer">
        <span class="item-list__foot" data-role="scene-count">
          <template v-if="matches !== null">{{ matches.length }} of {{ itemTotal }} items</template>
          <template v-else>{{ itemTotal }} {{ itemTotal === 1 ? "item" : "items" }}</template>
        </span>
        <span v-if="groupable" class="item-list__with">
          <UiButton
            variant="ghost"
            size="sm"
            class="item-list__group"
            :shortcut="keyLabel('Mod+G')"
            data-testid="scene-group"
            @click="emit('group')"
            >Group</UiButton
          >
          <UiExplain v-bind="explain('group')" />
        </span>
      </div>
    </template>
  </UiPanel>
</template>

<style scoped>
.item-list {
  min-height: 0;
  height: 100%;
}
.item-list :deep(.ui-panel__actions) {
  flex-wrap: wrap;
}
.item-list :deep(.ui-panel__body) {
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.item-list__meta {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--ink-3);
  font-size: var(--text-xs);
  white-space: nowrap;
}
.item-list__all {
  white-space: nowrap;
}
.item-list__filter {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  height: var(--control-h-sm);
  margin: 0 var(--space-4) var(--space-3);
  padding: 0 var(--space-3);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  color: var(--ink-3);
  background: var(--surface-0);
}
.item-list__filter:focus-within {
  border-color: var(--action-line);
}
/* The field itself draws no outline: the ring every control shows goes round the whole box. */
.item-list__filter:has(.item-list__input:focus-visible) {
  outline: 3px solid var(--focus);
  outline-offset: 2px;
}
.item-list__input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  color: var(--ink);
  background: transparent;
  font: var(--text-xs) var(--font-sans);
}
.item-list__rows {
  flex: 1;
  min-height: 0;
  container-type: inline-size;
  margin: 0;
  padding: 0 0 var(--space-3);
  overflow-y: auto;
  list-style: none;
  outline: 0;
}
.item-list__rows:focus-visible {
  box-shadow: inset 0 0 0 2px var(--focus);
}
.item-list__heading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-5) var(--space-1);
  color: var(--ink-3);
  font: var(--weight-bold) var(--text-2xs) var(--font-sans);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
}
.item-list__row {
  position: relative;
  display: grid;
  grid-template-columns: 12px 12px minmax(8ch, 1fr) auto 28px 12px 24px;
  align-items: center;
  gap: var(--space-2);
  height: 30px;
  padding: 0 var(--space-4) 0 var(--space-3);
  color: var(--ink-2);
  font-size: var(--text-sm);
  cursor: pointer;
  /* Shift+click extends the item selection and leaves the text alone. */
  user-select: none;
}
.item-list__row > * {
  grid-row: 1;
}
.item-list__row[aria-level="2"] {
  padding-left: var(--space-7);
}
.item-list__row[aria-level="3"] {
  padding-left: calc(var(--space-7) + var(--space-6));
}
.item-list__swatches {
  grid-column: 4;
  display: flex;
  gap: var(--space-0);
}
.item-list__swatches i {
  width: 8px;
  height: 8px;
  border-radius: var(--radius-sm);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.item-list__row.is-group {
  color: var(--ink);
}
.item-list__twisty {
  grid-column: 1;
  display: grid;
  place-items: center;
  color: var(--ink-3);
}
.item-list__row.is-dim {
  color: var(--ink-3);
}
.item-list__row.is-hover,
.item-list__row.is-cursor {
  background: var(--surface-2);
}
.item-list__row.is-cursor {
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.item-list__row[aria-selected="true"] {
  color: var(--ink);
  background: var(--action-soft);
}
.item-list__row[aria-selected="true"]::before {
  content: "";
  position: absolute;
  top: var(--space-1);
  bottom: var(--space-1);
  left: 0;
  width: 2px;
  border-radius: var(--radius-sm);
  background: var(--action);
}
.item-list__row[draggable="true"] {
  cursor: grab;
}
.item-list__row.is-dragged {
  opacity: 0.4;
}
.item-list__row.is-drop-before {
  box-shadow: inset 0 2px 0 0 var(--action);
}
.item-list__row.is-drop-after {
  box-shadow: inset 0 -2px 0 0 var(--action);
}
.item-list__swatch {
  grid-column: 2;
  width: 12px;
  height: 12px;
  border-radius: var(--radius-sm);
  box-shadow: inset 0 0 0 1px var(--hairline-strong);
}
.item-list__swatch.is-empty {
  background: repeating-linear-gradient(45deg, var(--surface-3) 0 2px, transparent 2px 4px);
}
.item-list__label {
  grid-column: 3;
  display: flex;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
}
.item-list__head {
  min-width: 1.5em;
  overflow: hidden;
  text-overflow: ellipsis;
}
.item-list__tail {
  flex: none;
  white-space: pre;
}
.item-list__lenses {
  grid-column: 4;
  display: flex;
  gap: var(--space-1);
  color: var(--ink-3);
}
.item-list__tag {
  grid-column: 4;
  padding: 0 var(--space-1);
  border: 1px solid var(--hairline-strong);
  border-radius: var(--radius-sm);
  color: var(--ink-3);
  font: var(--text-2xs) / 1.4 var(--font-mono);
}
.item-list__count {
  grid-column: 5;
  color: var(--ink-3);
  font: var(--text-2xs) var(--font-mono);
  text-align: right;
}
.item-list__lock {
  grid-column: 6;
  display: grid;
  color: var(--ink-3);
}
/* A narrow list (1024 wide) keeps the names: the counts and chips go first. */
@container (max-width: 232px) {
  .item-list__row {
    grid-template-columns: 12px 12px minmax(8ch, 1fr) 12px 24px;
  }
  .item-list__count,
  .item-list__tag,
  .item-list__swatches {
    display: none;
  }
  .item-list__lock {
    grid-column: 4;
  }
  .item-list__more {
    grid-column: 5;
  }
}
.item-list__row.is-later {
  color: var(--ink-3);
}
.item-list__row.is-later .item-list__swatch {
  opacity: 0.5;
}
.item-list__marker {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  height: 24px;
  padding: 0 var(--space-4) 0 var(--space-3);
  color: var(--action);
  font-size: var(--text-xs);
  font-weight: var(--weight-bold);
  box-shadow: inset 0 -1px 0 0 var(--action-line);
}
/* A row's menu has its own place at the row's right end, on every row, so it covers nothing. */
.item-list__more {
  grid-column: 7;
  display: grid;
  place-items: center;
  width: 24px;
  height: 24px;
}
.item-list__more :deep(.ui-icon-btn) {
  width: 24px;
  height: 24px;
}
/* A row the pointer has left shows its menu only while the menu is open. */
.item-list__row:not(:hover, .is-hover, .is-cursor, [aria-selected="true"])
  .item-list__more:not(:has([aria-expanded="true"])) {
  visibility: hidden;
}
.item-list__empty {
  padding: var(--space-4) var(--space-5);
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.item-list__footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  min-height: var(--control-h-sm);
}
.item-list__foot {
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.item-list__with {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
}
.item-list__group {
  color: var(--ink-2);
}
</style>
