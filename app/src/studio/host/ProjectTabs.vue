<script setup lang="ts">
import UiIcon from "../../ui/UiIcon.vue";
/**
 * The project frame's open-document tabs. Pure: the host supplies the tab
 * rows and the selected key; the component reports `select` and `close`
 * requests. `close` names the tab to hide — the host decides what that
 * means for the document surface, and it never implies a commit, deletion or
 * draft mutation. A tab whose key left the document set stays listed,
 * marked missing.
 */
import { computed, nextTick, onWatcherCleanup, ref, useTemplateRef, watch } from "vue";
import UiChip from "../../ui/UiChip.vue";

/** One open tab: identity, resolved name, draft and availability state. */
interface ProjectStudioTab {
  readonly key: string;
  readonly label: string;
  readonly name?: string;
  readonly dirty: boolean;
  /** The key no longer names a document in the current set — a shown state. */
  readonly missing: boolean;
}

const {
  tabs,
  selectedKey = null,
  pending = false,
} = defineProps<{
  readonly pending?: boolean;
  /** The open document rows, in the host's tab order. */
  readonly tabs: readonly ProjectStudioTab[];
  /** The selected document key, or null on the overview. */
  readonly selectedKey?: string | null;
}>();
const emit = defineEmits<{
  select: [key: string];
  close: [key: string];
}>();

const root = useTemplateRef("root");
/** The tab keyboard focus roves on; the close buttons stay out of it. */
const focusKey = ref<string>();
/** Whether focus currently lives inside the strip (set by focusin/focusout). */
const focusWithin = ref(false);

const rovingKey = computed<string | undefined>(() => {
  if (focusKey.value !== undefined && tabs.some((tab) => tab.key === focusKey.value))
    return focusKey.value;
  if (selectedKey !== null && tabs.some((tab) => tab.key === selectedKey)) return selectedKey;
  return tabs[0]?.key;
});

function tabElement(key: string): HTMLElement | undefined {
  return root.value?.querySelector<HTMLElement>(`[data-tab-key="${CSS.escape(key)}"]`) ?? undefined;
}

/**
 * Roving focus: the strip is one tab stop; Arrow keys and Home/End move
 * between tab names, Enter or a click selects, and Delete on the focused
 * tab asks to close it. A re-rendered or shortened list keeps focus on the
 * surviving row — see the watch below for removal.
 */
function onKeydown(event: KeyboardEvent): void {
  const keys = tabs.map((tab) => tab.key);
  const from = keys.indexOf((event.target as HTMLElement).dataset["tabKey"] ?? "");
  const index = from >= 0 ? from : keys.indexOf(rovingKey.value ?? "");
  if (event.key === "Delete") {
    const key = keys[index];
    if (key !== undefined) {
      event.preventDefault();
      emit("close", key);
    }
    return;
  }
  let next: number | undefined;
  if (event.key === "ArrowRight") next = Math.min(index + 1, keys.length - 1);
  else if (event.key === "ArrowLeft") next = Math.max(index - 1, 0);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = keys.length - 1;
  else return;
  event.preventDefault();
  const key = keys[next];
  if (key !== undefined) tabElement(key)?.focus();
}

function selectTab(event: MouseEvent, key: string): void {
  (event.currentTarget as HTMLButtonElement).focus({ preventScroll: true });
  emit("select", key);
}

function onFocusout(event: FocusEvent): void {
  if (!root.value?.contains(event.relatedTarget as Node | null)) focusWithin.value = false;
}

// A list update that removes the focused tab lands focus on the row that
// took its slot — only while the strip held focus, so a background update
// never steals it.
watch(
  () => tabs,
  (next: readonly ProjectStudioTab[], prev: readonly ProjectStudioTab[]) => {
    const focused = focusKey.value;
    if (!focusWithin.value || focused === undefined || next.some((tab) => tab.key === focused))
      return;
    const slot = Math.min(
      Math.max(
        prev.findIndex((tab) => tab.key === focused),
        0,
      ),
      next.length - 1,
    );
    const key = next[slot]?.key;
    focusKey.value = key;
    void nextTick(() => {
      if (key !== undefined) tabElement(key)?.focus();
    });
  },
);

/** The open tab stays in sight when it changes, and when the strip gets less room. */
function showSelectedTab(): void {
  if (selectedKey === null) return;
  const tab = tabElement(selectedKey);
  const strip = root.value;
  if (!tab || !strip) return;
  // Offsets are whole pixels and a tab's width is not, so its end takes one more.
  const end = tab.offsetLeft + tab.offsetWidth + 1;
  if (tab.offsetLeft < strip.scrollLeft) strip.scrollLeft = tab.offsetLeft;
  else if (end > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = end - strip.clientWidth;
}
watch(
  () => [selectedKey, tabs],
  () => void nextTick(showSelectedTab),
  { immediate: true },
);
watch(
  root,
  (strip) => {
    if (!strip) return;
    const observer = new ResizeObserver(showSelectedTab);
    observer.observe(strip);
    onWatcherCleanup(() => observer.disconnect());
  },
  { flush: "post" },
);

/** The word a tab shows beside the name of a document the saved game lacks. */
function tabState(tab: ProjectStudioTab): string | undefined {
  if (!tab.missing) return undefined;
  return tab.dirty ? (pending ? "Draft" : "Not saved") : "Missing";
}
function tabLabel(tab: ProjectStudioTab): string {
  const change = tab.dirty ? (pending ? "pending change" : "unsaved changes") : undefined;
  return [tab.name ?? tab.label, tabState(tab) ?? change].filter(Boolean).join(", ");
}
</script>

<template>
  <div
    ref="root"
    class="project-tabs"
    data-testid="project-studio-tabs"
    @keydown="onKeydown"
    @focusin="focusWithin = true"
    @focusout="onFocusout"
  >
    <div role="tablist" aria-label="Open documents" class="project-tabs__list">
      <button
        v-for="(tab, index) in tabs"
        :key="tab.key"
        type="button"
        role="tab"
        class="project-tabs__tab"
        :class="{ 'project-tabs__tab--missing': tab.missing }"
        :style="{ gridColumn: index + 1 }"
        :aria-selected="tab.key === selectedKey"
        :aria-label="tabLabel(tab)"
        aria-keyshortcuts="Delete"
        :tabindex="rovingKey === tab.key ? 0 : -1"
        :data-tab-key="tab.key"
        :data-testid="`project-tab-${tab.key}`"
        :title="tab.name !== undefined ? `${tab.label}: ${tab.name}` : tab.label"
        @click="selectTab($event, tab.key)"
        @focus="focusKey = tab.key"
      >
        <span
          class="project-tabs__dot"
          :class="{ 'project-tabs__dot--dirty': tab.dirty }"
          :aria-hidden="!pending || !tab.dirty"
          :aria-label="pending && tab.dirty ? 'Pending change' : undefined"
        ></span>
        <span class="project-tabs__text">{{ tab.name ?? tab.label }}</span>
        {{ " " }}<UiChip v-if="tab.missing" tone="warn">{{ tabState(tab) }}</UiChip>
      </button>
    </div>
    <!-- A tab list holds only tabs, so each × follows the list and is drawn over its tab's end. -->
    <button
      v-for="(tab, index) in tabs"
      :key="tab.key"
      type="button"
      class="project-tabs__close"
      :style="{ gridColumn: index + 1 }"
      :aria-label="`Close ${tab.name ?? tab.label}`"
      :data-testid="`project-tab-close-${tab.key}`"
      tabindex="-1"
      @click="emit('close', tab.key)"
    >
      <UiIcon name="x" :size="16" />
    </button>
  </div>
</template>

<style scoped>
.project-tabs {
  --close-width: calc(16px + 2 * var(--space-2));
  position: relative;
  display: grid;
  grid-auto-columns: max-content;
  justify-content: start;
  overflow-x: auto;
  min-height: var(--control-h-sm);
  padding-inline-end: 1px;
}
.project-tabs__list {
  display: contents;
}
.project-tabs__tab,
.project-tabs__close {
  grid-row: 1;
  border: 0;
  background: transparent;
  cursor: pointer;
}
.project-tabs__tab {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  max-width: 220px;
  box-sizing: border-box;
  padding: 0 calc(var(--close-width) + var(--space-1)) 0 var(--space-3);
  border-right: 1px solid var(--hairline);
  color: var(--ink-2);
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.project-tabs__tab[aria-selected="true"] {
  color: var(--ink);
  background: var(--surface-2);
  box-shadow: inset 0 2px 0 var(--action);
}
.project-tabs__tab--missing {
  opacity: 0.75;
}
.project-tabs__dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: transparent;
}
.project-tabs__dot--dirty {
  background: var(--action);
}
.project-tabs__text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.project-tabs__close {
  justify-self: end;
  z-index: 1;
  width: var(--close-width);
  margin-right: 1px;
  padding: 0;
  color: var(--ink-3);
}
.project-tabs__close:hover {
  color: var(--ink);
}
.project-tabs :focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
</style>
