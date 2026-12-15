<script setup lang="ts">
import UiInput from "../../ui/UiInput.vue";
import UiDisclosure from "../../ui/UiDisclosure.vue";
import UiBanner from "../../ui/UiBanner.vue";
import { numberedLabel, numberedSlot } from "../../../../src/logic/numberedLabels.ts";
import { systemName } from "../../../../src/logic/systemNames.ts";
import ActionMenu from "../../ui/ActionMenu.vue";
import {
  computed,
  ref,
  shallowRef,
  useTemplateRef,
  watch,
  onWatcherCleanup,
  nextTick,
  onMounted,
  onBeforeUnmount,
} from "vue";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import { renameBindingInWorkspace, workspaceBindingInfos } from "../../shell/workspaceNames.ts";
import type { BindingInfo } from "../../../../src/logic/projectNames.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import ViewThumbnail from "./ViewThumbnail.vue";
import UiExplain from "../../ui/UiExplain.vue";
import UiButton from "../../ui/UiButton.vue";
import UiSegmented from "../../ui/UiSegmented.vue";
import type { WorkspacePartGroup } from "../host/workspaceParts.ts";
import { readBindingsDocument } from "../../../../src/authoring/projectDocuments.ts";
import {
  bindingNameError,
  FIRST_STATE_NUMBER,
  type StateBindingError,
  type StateBindingInput,
} from "./stateBindings.ts";
import {
  sameProjectContent,
  type ProjectContent,
} from "../../../../src/authoring/projectContent.ts";
const props = defineProps<{
  active?: boolean;
  readOnly?: boolean;
  groups: readonly WorkspacePartGroup[];
  selected: string | undefined;
  pending?: readonly string[];
  bindings?: string | undefined;
  thumbnails: Readonly<Record<string, string>>;
  views?: Readonly<Record<string, Uint8Array>>;
  profile?: AgiProfile;
  addGroups?: readonly string[];
  nameState: (input: StateBindingInput) => Promise<StateBindingError | undefined>;
  /** A room whose name is being edited in place (a fresh add starts there). */
  renameRoom?: number | undefined;
}>();
const emit = defineEmits<{
  open: [key: string, room?: number];
  add: [group: string, option?: string];
  rename: [room: number, title: string];
  renameCancel: [];
  remove: [key: string, room?: number];
  number: [key: string, room?: number];
}>();
const engine = useEngineApi();
const workspace = useWorkspaceEditor();
const acceptedNames = shallowRef<BindingInfo[]>([]);
const names = computed(() => {
  if (props.bindings === undefined) return acceptedNames.value;
  try {
    return Object.entries(readBindingsDocument(props.bindings))
      .sort(([a, left], [b, right]) =>
        left.kind === right.kind
          ? left.num - right.num || (a < b ? -1 : a > b ? 1 : 0)
          : left.kind < right.kind
            ? -1
            : 1,
      )
      .map(([name, binding]) => ({
        name,
        ...binding,
        uses:
          acceptedNames.value.find((info) => info.kind === binding.kind && info.num === binding.num)
            ?.uses ?? [],
      }));
  } catch {
    return acceptedNames.value;
  }
});
let revealTimer: ReturnType<typeof setTimeout> | undefined;
onBeforeUnmount(() => clearTimeout(revealTimer));
watch(
  () => props.active,
  (active) => {
    if (!active) clearTimeout(revealTimer);
  },
);
function revealState(event: MouseEvent, info: BindingInfo): void {
  clearTimeout(revealTimer);
  // Keyboard activation reveals immediately. A pointer click waits for the
  // double-click gesture before closing Parts on a phone.
  if (event.detail === 0) workspace.findReferences(info);
  else {
    const session = engine.getProjectSession();
    revealTimer = setTimeout(() => {
      if (props.active && engine.getProjectSession() === session) workspace.findReferences(info);
    }, 250);
  }
}
function findPartReferences(key: string): void {
  const [kind, number] = key.split(":");
  if (number === undefined) return;
  workspace.findReferences(
    resourceName(key) ?? { name: "", kind: kind!, num: Number(number), uses: [] },
  );
}
/**
 * In-place renaming of a name: ⋯ › Rename or a double-click turns the row's
 * name into a field. Enter keeps the new name, Esc puts the old one back and
 * leaving a changed name keeps it.
 */
const renaming = ref<{ row: string; name: string }>();
const renameValue = ref("");
const renameError = ref("");
const renameBusy = ref(false);
const nameInput = useTemplateRef("nameInput");
function startRename(row: string, name: string): void {
  clearTimeout(revealTimer);
  if (props.readOnly) return;
  renaming.value = { row, name };
  renameValue.value = name;
  renameError.value = "";
}
watch(
  [renaming, nameInput],
  ([current, element], [previous]) => {
    // A ref inside v-for collects an array; one name field shows at a time.
    const target = Array.isArray(element) ? element[0] : element;
    if (!target || current === previous) return;
    target.focus();
    target.select();
  },
  { flush: "post" },
);
function cancelRename(): void {
  renaming.value = undefined;
  renameError.value = "";
}
async function commitRename(): Promise<void> {
  const current = renaming.value;
  if (!current || renameBusy.value) return;
  const next = renameValue.value.trim();
  if (!next || next === current.name) {
    cancelRename();
    return;
  }
  const invalidName = bindingNameError(next);
  if (invalidName) {
    renameError.value = invalidName;
    return;
  }
  if (names.value.some((info) => info.name === next)) {
    renameError.value = "That name is taken. Choose another.";
    return;
  }
  renameBusy.value = true;
  renameError.value = "";
  try {
    await renameBindingInWorkspace(engine, workspace.flush.value, current.name, next);
    if (renaming.value === current) renaming.value = undefined;
  } catch (cause) {
    renameError.value = cause instanceof Error ? cause.message : String(cause);
  } finally {
    renameBusy.value = false;
  }
}
function enterRename(event: KeyboardEvent): void {
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  void commitRename();
}
/** Leaving the field keeps a changed name; an unchanged one closes the field. */
function blurName(): void {
  if (!renaming.value || renameBusy.value) return;
  if (renameValue.value.trim() === renaming.value.name) cancelRename();
  else void commitRename();
}
/** The Game state + row: name a flag or variable in place. */
const namingOpen = ref(false);
const namingKind = ref<"flag" | "variable">("flag");
const namingNum = ref<number | string>(0);
const namingName = ref("");
const namingError = ref("");
const namingBusy = ref(false);
const namingNameInput = useTemplateRef("namingNameInput");
const namingNumInput = useTemplateRef("namingNumInput");
const nextFree = computed(() => {
  const used = new Set(
    names.value.filter((info) => info.kind === namingKind.value).map((info) => info.num),
  );
  let num: number = FIRST_STATE_NUMBER[namingKind.value];
  while (used.has(num) && num < 255) num++;
  return num;
});
// Switching between Flag and Variable suggests that kind's next free number.
watch(namingKind, () => {
  if (namingOpen.value) namingNum.value = nextFree.value;
});
function openNaming(): void {
  if (namingBusy.value) return;
  namingOpen.value = true;
  namingNum.value = nextFree.value;
  namingName.value = "";
  namingError.value = "";
}
async function submitName(): Promise<void> {
  if (props.readOnly || namingBusy.value) return;
  namingBusy.value = true;
  const error = await props.nameState({
    kind: namingKind.value,
    num: namingNum.value,
    name: namingName.value,
  });
  namingBusy.value = false;
  if (error) {
    namingError.value = error.message;
    await nextTick();
    const fields = error.field === "number" ? namingNumInput.value : namingNameInput.value;
    fields?.[0]?.focus();
  } else {
    namingOpen.value = false;
  }
}
const DEFAULT_ADD_GROUPS = [
  "GAME STATE",
  "ROOMS",
  "SHARED LOGIC",
  "PICTURES",
  "VIEWS",
  "SOUNDS",
  "OBJECTS",
  "WORDS",
];
const availableAddGroups = computed(() => props.addGroups ?? DEFAULT_ADD_GROUPS);
const sharedOpen = ref(false);
function sectionAdd(label: string): void {
  if (label === "GAME STATE") openNaming();
  else if (label === "SHARED LOGIC") sharedOpen.value = !sharedOpen.value;
  else emit("add", label);
}
function addShared(option: string): void {
  sharedOpen.value = false;
  emit("add", "SHARED LOGIC", option);
}
const stateNames = computed(() =>
  names.value.filter((info) => ["flag", "variable"].includes(info.kind)),
);
const creatorNames = computed(() =>
  stateNames.value.filter((info) => info.name !== systemName(info.kind, info.num)),
);
/** In-place room naming: a fresh add pre-fills "Room N" selected, typing replaces it. */
const editingRoomLocal = ref<number>();
const editingRoom = computed(() => editingRoomLocal.value ?? props.renameRoom);
const roomTitle = ref("");
const renameInput = useTemplateRef("renameInput");
function roomLabel(room: number): string {
  const row = props.groups
    .flatMap((group) => group.entries)
    .find((row) => row.id === `room:${room}`);
  return numberedLabel("room", room, { name: row?.title ?? "" });
}
function startRoomRename(room: number): void {
  roomTitle.value = roomLabel(room);
  editingRoomLocal.value = room;
}
watch(
  () => props.renameRoom,
  (room) => {
    if (room !== undefined) roomTitle.value = roomLabel(room);
  },
  { immediate: true },
);
watch(
  [editingRoom, renameInput],
  ([, element]) => {
    // A ref inside v-for collects an array; one rename form shows at a time.
    const target = Array.isArray(element) ? element[0] : element;
    if (!target) return;
    target.focus();
    target.select();
  },
  { flush: "post" },
);
function commitRoomRename(room: number): void {
  if (editingRoom.value === undefined) return;
  const title = roomTitle.value.trim();
  editingRoomLocal.value = undefined;
  if (title) emit("rename", room, title);
  else emit("renameCancel");
}
function enterRoomRename(event: KeyboardEvent, room: number): void {
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  commitRoomRename(room);
}
function cancelRoomRename(): void {
  editingRoomLocal.value = undefined;
  emit("renameCancel");
}
/** Leaving a typed name commits it; a fresh default stays ready for naming. */
function blurRename(room: number): void {
  if (editingRoomLocal.value !== undefined || roomTitle.value.trim() !== roomLabel(room))
    commitRoomRename(room);
}
let previousInputs: Record<string, ProjectContent | undefined> | undefined;
let previousProfile: string | undefined;
let previousSession: ReturnType<typeof engine.getProjectSession> | undefined;
watch(
  () => [engine.state.phase, engine.state.patchTick],
  () => {
    const session = engine.getProjectSession();
    if (session !== previousSession) {
      previousInputs = undefined;
      previousProfile = undefined;
      previousSession = session;
    }
    function refresh(): void {
      try {
        const snapshot = session?.workingSnapshot();
        const profile = props.profile?.id ?? "2.936";
        const inputs = Object.fromEntries(
          (snapshot?.keys ?? [])
            .filter((key) => key === "bindings" || key === "words" || key.startsWith("logic:"))
            .map((key) => [key, snapshot?.read(key)?.content]),
        );
        // Save notifications and art edits keep the same name inputs. Avoid
        // rebuilding the whole LOGIC operand index for those notifications.
        const previous = previousInputs;
        if (
          previous !== undefined &&
          previousProfile === profile &&
          Object.keys(previous).length === Object.keys(inputs).length &&
          Object.entries(inputs).every(
            ([key, content]) =>
              Object.hasOwn(previous, key) && sameProjectContent(previous[key], content),
          )
        )
          return;
        // A damaged source is retried when its inputs change, just like a valid one.
        previousInputs = inputs;
        previousProfile = profile;
        acceptedNames.value = snapshot ? workspaceBindingInfos(snapshot, profile) : [];
      } catch {
        acceptedNames.value = [];
      }
    }
    refresh();
    const off = session?.subscribe(refresh);
    onWatcherCleanup(() => off?.());
  },
  { immediate: true },
);
function resourceName(key: string): BindingInfo | undefined {
  return names.value.find((info) => `${info.kind}:${info.num}` === key);
}
const root = useTemplateRef("root");
function rememberScroll(): void {
  if (props.active !== false) workspace.partsScroll.value = root.value?.scrollTop ?? 0;
}
async function restoreScroll(): Promise<void> {
  await nextTick();
  if (root.value) root.value.scrollTop = workspace.partsScroll.value;
}
onMounted(restoreScroll);
watch(
  () => props.active,
  (active) => {
    if (active !== false) void restoreScroll();
  },
);
const focused = ref("");
const rows = computed(() => props.groups.flatMap((group) => group.entries));
const roving = computed(
  () =>
    rows.value.find((row) => row.id === focused.value)?.id ??
    rows.value.find((row) => row.key === props.selected)?.id ??
    rows.value[0]?.id,
);
let search = "";
let lastKey = 0;
function onKey(event: KeyboardEvent): void {
  const buttons = [...(root.value?.querySelectorAll<HTMLButtonElement>("[data-part-row]") ?? [])];
  const index = buttons.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  let next: number | undefined;
  if (event.key === "ArrowDown") next = Math.min(index + 1, buttons.length - 1);
  else if (event.key === "ArrowUp") next = Math.max(index - 1, 0);
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = buttons.length - 1;
  else if (
    event.key.length === 1 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.altKey &&
    event.key !== " "
  ) {
    search = (Date.now() - lastKey > 700 ? "" : search) + event.key.toLowerCase();
    lastKey = Date.now();
    for (let offset = 1; offset <= rows.value.length; offset++) {
      const at = (index + offset) % rows.value.length;
      if (rows.value[at]?.label.toLowerCase().startsWith(search)) {
        next = at;
        break;
      }
    }
  } else return;
  event.preventDefault();
  if (next !== undefined) buttons[next]?.focus();
}
</script>
<template>
  <nav
    ref="root"
    class="parts-list"
    aria-label="Parts list"
    data-testid="parts-list"
    @keydown="onKey"
    @scroll="rememberScroll"
  >
    <section v-for="group in groups" :key="group.label">
      <header>
        <h2>
          <UiExplain
            :term="`parts-${group.label.toLowerCase().replaceAll(' ', '-')}`"
            :name="group.label"
            :says="group.help"
            >{{ group.label }}</UiExplain
          >
        </h2>
        <button
          v-if="availableAddGroups.includes(group.label)"
          type="button"
          class="parts-add"
          :disabled="readOnly"
          :data-testid="group.label === 'GAME STATE' ? 'add-game-state' : undefined"
          :title="readOnly ? 'Editing is paused. Download your unsaved edits, then reload.' : ''"
          :aria-label="`Add ${group.label === 'GAME STATE' ? 'a flag or variable' : group.label === 'ROOMS' ? 'a room' : group.label === 'SHARED LOGIC' ? 'shared logic' : group.label === 'PICTURES' ? 'a picture' : group.label === 'VIEWS' ? 'a view' : group.label === 'OBJECTS' ? 'an object' : group.label === 'WORDS' ? 'a word' : 'a sound'}`"
          @click="sectionAdd(group.label)"
        >
          +
        </button>
      </header>
      <UiDisclosure
        v-if="
          group.label === 'SHARED LOGIC' && availableAddGroups.includes(group.label) && sharedOpen
        "
        id="shared-logic-add"
        v-model:open="sharedOpen"
        label="Add shared logic"
        variant="inline"
        test-id="shared-logic-add"
      >
        <div
          class="shared-add"
          role="menu"
          aria-label="Shared code"
          data-testid="shared-add"
          @keydown.esc.stop="sharedOpen = false"
        >
          <button type="button" role="menuitem" @click="addShared('menus')">
            Menus and Save/Restore
          </button>
          <button type="button" role="menuitem" @click="addShared('game-over')">Game over</button>
          <button type="button" role="menuitem" @click="addShared('score')">Score screen</button>
          <button type="button" role="menuitem" @click="addShared('empty')">
            Empty shared code
          </button>
        </div>
      </UiDisclosure>
      <div v-for="row in group.entries" :key="row.id" class="part-row">
        <form
          v-if="row.id === `room:${row.room}` && editingRoom === row.room"
          class="part part-rename-form"
          data-testid="room-rename-form"
          @submit.prevent="commitRoomRename(row.room!)"
        >
          <UiInput
            size="sm"
            ref="renameInput"
            v-model="roomTitle"
            data-testid="room-rename-input"
            aria-label="Room name"
            maxlength="160"
            @focus="($event.target as HTMLInputElement).select()"
            @keydown.enter="enterRoomRename($event, row.room!)"
            @keydown.esc.stop="cancelRoomRename"
            @blur="blurRename(row.room!)"
          />
        </form>
        <UiInput
          size="sm"
          v-else-if="renaming?.row === `part:${row.id}`"
          ref="nameInput"
          v-model="renameValue"
          class="part part-name-input"
          :class="{ 'part--child': row.child }"
          :aria-label="`New name for ${renaming.name}`"
          :aria-invalid="renameError ? 'true' : undefined"
          maxlength="64"
          :readonly="renameBusy"
          @keydown.enter="enterRename"
          @keydown.esc.stop.prevent="cancelRename"
          @blur="blurName"
        />
        <button
          v-else
          type="button"
          class="part"
          :class="{ 'part--child': row.child, 'part--selected': row.key === selected }"
          :tabindex="roving === row.id ? 0 : -1"
          :aria-current="row.key === selected ? 'true' : undefined"
          :data-part-row="row.id"
          :data-testid="`part-${row.id}`"
          @focus="focused = row.id"
          @click="emit('open', row.key, row.room)"
          @dblclick.stop.prevent="
            row.id === `room:${row.room}`
              ? !readOnly && startRoomRename(row.room!)
              : resourceName(row.key) && startRename(`part:${row.id}`, resourceName(row.key)!.name)
          "
        >
          <img v-if="thumbnails[row.id]" :src="thumbnails[row.id]" alt="" />
          <ViewThumbnail
            v-if="views?.[row.key] && profile"
            :bytes="views[row.key]!"
            :profile="profile"
          />
          <span
            >{{
              row.child && resourceName(row.key)
                ? numberedLabel(
                    resourceName(row.key)!.kind,
                    resourceName(row.key)!.num,
                    { name: resourceName(row.key)!.name },
                    "row",
                  )
                : row.label
            }}<small v-if="row.secondary"> · {{ row.secondary }}</small></span
          ><i v-if="pending?.includes(row.key)" class="draft-dot" aria-label="Pending change"></i
          ><i v-if="row.live" class="live-dot" aria-label="Hero here"></i>
        </button>
        <ActionMenu
          v-if="
            /^(logic|picture|view|sound):/.test(row.key) || ['inventory', 'words'].includes(row.key)
          "
          class="part-menu"
          :label="`Actions for ${row.id === `room:${row.room}` ? roomLabel(row.room!) : (resourceName(row.key)?.name ?? row.label)}`"
          icon="ellipsis"
          icon-only
          size="sm"
          :disabled="readOnly"
        >
          <button
            v-if="row.id === `room:${row.room}`"
            role="menuitem"
            :aria-label="`Rename ${roomLabel(row.room!)}`"
            @click="startRoomRename(row.room!)"
          >
            Rename
          </button>
          <button
            v-else-if="resourceName(row.key)"
            role="menuitem"
            :aria-label="`Rename ${resourceName(row.key)!.name}`"
            @click="startRename(`part:${row.id}`, resourceName(row.key)!.name)"
          >
            Rename
          </button>
          <button v-if="row.key.includes(':')" role="menuitem" @click="findPartReferences(row.key)">
            Find references
          </button>
          <button
            v-if="row.key.includes(':')"
            role="menuitem"
            @click="emit('number', row.key, row.room)"
          >
            Change number…
          </button>
          <button
            role="menuitem"
            class="danger"
            @click="emit('remove', row.key, row.id === `room:${row.room}` ? row.room : undefined)"
          >
            {{ row.id === `room:${row.room}` ? "Delete room…" : "Delete…" }}
          </button>
        </ActionMenu>
        <UiBanner
          v-if="renaming?.row === `part:${row.id}` && renameError"
          tone="warn"
          class="part-name-error"
        >
          {{ renameError }}
        </UiBanner>
      </div>
      <form
        v-if="group.label === 'GAME STATE' && namingOpen"
        class="game-state-naming"
        data-testid="game-state-naming"
        novalidate
        @submit.prevent="submitName"
      >
        <div class="game-state-naming__row">
          <UiSegmented
            v-model="namingKind"
            label="Kind"
            :options="[
              { value: 'flag', label: 'Flag', disabled: readOnly || namingBusy },
              { value: 'variable', label: 'Variable', disabled: readOnly || namingBusy },
            ]"
          />
        </div>
        <div class="game-state-naming__row">
          <UiInput
            ref="namingNumInput"
            size="sm"
            v-model="namingNum"
            type="number"
            :min="FIRST_STATE_NUMBER[namingKind]"
            max="255"
            :disabled="readOnly || namingBusy"
            data-testid="game-state-num"
            :aria-label="namingKind === 'flag' ? 'Flag number' : 'Variable number'"
          />
          <UiInput
            ref="namingNameInput"
            size="sm"
            v-model="namingName"
            :disabled="readOnly || namingBusy"
            data-testid="game-state-name"
            aria-label="Name"
            placeholder="name_it_like_this"
          />
        </div>
        <UiBanner v-if="namingError" tone="warn" class="game-state-naming__error">
          {{ namingError }}
        </UiBanner>
        <div class="game-state-naming__row">
          <UiButton
            size="sm"
            type="submit"
            :disabled="readOnly || namingBusy"
            :title="readOnly ? 'Editing is paused.' : namingBusy ? 'Adding the name…' : undefined"
            >Add</UiButton
          >
          <UiButton
            size="sm"
            variant="ghost"
            :disabled="namingBusy"
            :title="namingBusy ? 'Adding the name…' : undefined"
            @click="namingOpen = false"
            >Cancel</UiButton
          >
        </div>
      </form>
      <section v-if="group.label === 'GAME STATE' && creatorNames.length" class="game-state">
        <div v-for="info in creatorNames" :key="info.name" class="state-row">
          <UiInput
            size="sm"
            v-if="renaming?.row === `state:${info.name}`"
            ref="nameInput"
            v-model="renameValue"
            class="part-name-input"
            :aria-label="`New name for ${info.name}`"
            :aria-invalid="renameError ? 'true' : undefined"
            maxlength="64"
            :readonly="renameBusy"
            @keydown.enter="enterRename"
            @keydown.esc.stop.prevent="cancelRename"
            @blur="blurName"
          />
          <button
            v-else
            class="part"
            @click="revealState($event, info)"
            @dblclick.stop.prevent="startRename(`state:${info.name}`, info.name)"
          >
            {{ info.name }}<small>{{ numberedSlot(info.kind, info.num) }}</small>
          </button>
          <UiBanner
            v-if="renaming?.row === `state:${info.name}` && renameError"
            tone="warn"
            class="part-name-error"
          >
            {{ renameError }}
          </UiBanner>
          <ActionMenu
            class="state-actions"
            :label="`Actions for ${info.name}`"
            icon-only
            icon="ellipsis"
            size="sm"
          >
            <button type="button" role="menuitem" @click="workspace.findReferences(info)">
              Find references
            </button>
            <button
              type="button"
              role="menuitem"
              :disabled="readOnly"
              :title="
                readOnly
                  ? 'Editing is paused. Download your unsaved edits, then reload.'
                  : 'Rename this name'
              "
              :aria-label="`Rename ${info.name}`"
              @click="startRename(`state:${info.name}`, info.name)"
            >
              Rename
            </button>
          </ActionMenu>
        </div>
      </section>
    </section>
  </nav>
</template>
<style scoped>
.state-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  margin-block: var(--space-2);
}
.state-row .part {
  grid-column: 1;
  flex-direction: column;
  align-items: flex-start;
}
.state-row small {
  grid-column: 1;
  color: var(--ink-3);
  font-size: var(--text-2xs);
  padding-inline: var(--space-3);
}
.state-actions {
  grid-column: 2;
  grid-row: 1;
  align-self: center;
}
.part-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
}
.part-name-input {
  grid-column: 1;
  flex: 1;
  width: 100%;
  min-width: 0;
  cursor: text;
}
.part-name-error {
  flex-basis: 100%;
  grid-column: 1 / -1;
  margin: var(--space-1) 0 0;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
}
.part-row .part {
  flex: 1;
  min-width: 0;
}
.part-menu {
  flex: none;
}
.part small {
  color: var(--ink-3);
  font-size: inherit;
}
.game-state {
  margin-top: var(--space-3);
}
.part-rename-form {
  padding: 0;
}
.part-rename-form input {
  width: 100%;
}
.shared-add {
  display: grid;
  gap: var(--space-1);
  margin: var(--space-1) 0;
}
.shared-add button {
  border: 0;
  background: transparent;
  color: var(--ink);
  font: inherit;
  text-align: left;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius);
  cursor: pointer;
}
.shared-add button:hover,
.shared-add button:focus-visible {
  background: var(--action-soft);
}
.game-state-naming {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-2) 0;
  padding: var(--space-3);
  border: 1px solid var(--hairline);
  border-radius: var(--radius);
  background: var(--surface-0);
}
.game-state-naming__row {
  display: flex;
  gap: var(--space-2);
  align-items: center;
}
.game-state-naming__row input {
  min-width: 0;
}
.game-state-naming__row input[type="number"] {
  width: 5rem;
}
.game-state-naming__error {
  margin: 0;
  padding: var(--space-1) var(--space-2);
  font-size: var(--text-xs);
}
.parts-list {
  width: 100%;
  min-width: 0;
  overflow: auto;
  border-right: 1px solid var(--hairline);
  background: var(--surface-1);
  padding: var(--space-4) var(--space-2);
  box-sizing: border-box;
}
section + section {
  margin-top: var(--space-5);
}
header {
  display: flex;
  align-items: center;
  padding: 0 var(--space-2);
  gap: var(--space-1);
}
h2 {
  margin: 0;
  color: var(--ink-3);
  font: var(--weight-semibold) var(--text-xs) / var(--leading) var(--font-sans);
  letter-spacing: var(--tracking-caps);
}
.parts-add {
  margin-left: auto;
  border: 0;
  background: transparent;
  color: var(--ink-3);
  font-size: var(--text-lg);
  cursor: pointer;
}
.part {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: var(--control-h-sm);
  padding: var(--space-2) var(--space-3);
  border: 0;
  border-radius: var(--radius);
  background: transparent;
  color: var(--ink-2);
  font: var(--text-sm) / var(--leading) var(--font-sans);
  text-align: left;
  cursor: pointer;
}
.part:hover {
  background: var(--surface-3);
  color: var(--ink);
}
.part--selected {
  background: var(--action-soft);
  color: var(--ink);
}
.part--child {
  padding-left: var(--space-8);
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.part img {
  width: 44px;
  height: 32px;
  object-fit: contain;
  image-rendering: pixelated;
  background: var(--agi-0);
  border-radius: var(--radius-sm);
}
.part > span:not(.view-thumbnail) {
  flex: 1;
  min-width: 0;
}
.draft-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--radius-pill);
  background: var(--action);
}
.live-dot {
  width: 6px;
  height: 6px;
  flex: none;
  border-radius: var(--radius-pill);
  background: var(--ok);
}
</style>
