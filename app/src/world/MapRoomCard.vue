<script setup lang="ts">
/**
 * One room beside the map. In Create: its name, what happens there, its exits and Playing notes.
 * In Play: its picture and the notes. Mounted once for each room, so nothing that is typed can land
 * in another one.
 */
import {
  computed,
  nextTick,
  onBeforeUnmount,
  reactive,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from "vue";
import ActionMenu from "../ui/ActionMenu.vue";
import UiButton from "../ui/UiButton.vue";
import UiIconButton from "../ui/UiIconButton.vue";
import UiInput from "../ui/UiInput.vue";
import UiSelect from "../ui/UiSelect.vue";
import { stopRoomBuild } from "../authoring/stopRoomBuild.ts";
import { useEngineApi } from "../engine/engineContext.ts";
import { openReferenceUpload } from "../references/referenceUploadState.ts";
import { useProjectLabels } from "../shell/useProjectLabels.ts";
import { numberedLabel, numberedSlot } from "../../../src/logic/numberedLabels.ts";
import type { RoomGraphNode } from "../../../src/agent/roomMap.ts";
import { useNodeThumbs } from "./nodeThumbs.ts";
import { roomExits } from "./roomExits.ts";
import type { PlanRoomEdit } from "./useRoomMap.ts";

const {
  node,
  play = false,
  built = true,
  picture = false,
  readOnly = false,
} = defineProps<{
  node: RoomGraphNode;
  play?: boolean;
  /** The game has the room's LOGIC. */
  built?: boolean;
  /** The room draws a PICTURE that can be opened. */
  picture?: boolean;
  readOnly?: boolean;
}>();
const emit = defineEmits<{
  open: [kind: "picture" | "logic"];
  go: [room: number];
  remove: [];
}>();
const engine = useEngineApi();
const map = engine.roomMap;
const labels = useProjectLabels();
const { room } = node;
const nameOf = (num: number): string =>
  numberedLabel("room", num, {
    ...labels.value,
    name: map.drawn.value.nodes.find((other) => other.room === num)?.title ?? "",
  });
const title = computed(() => nameOf(room));
const thumbs = useNodeThumbs(map, () => (play ? [node] : []));

// ---- the texts of the plan -----------------------------------------------------

/** The typed texts. Each remembers the plan's text that it started from. */
const edit = shallowRef<PlanRoomEdit>();
watch(
  () => [map.canPlan.value, map.plannedEntry(room)],
  () => {
    if (play) return;
    if (edit.value) map.syncPlanEdit(edit.value);
    else edit.value = map.beginPlanEdit(room) ?? undefined;
  },
  { immediate: true },
);

// ---- the person's own notes -----------------------------------------------------

const stored = computed(() => map.noteFor(room));
const note = ref("");
/** The window in Play has the same note. */
watch(
  stored,
  (now, before = "") => {
    if (note.value.trim() === before) note.value = now;
  },
  { immediate: true },
);
function keepNote(): void {
  if (note.value.trim() !== stored.value) map.setNote(room, note.value.trim());
}
const briefField = useTemplateRef("briefField");
async function addNoteToRoom(byKey: boolean): Promise<void> {
  save();
  if ((await map.addNoteToRoom(room)) && byKey) briefField.value?.focus();
}
/** Nobody can write new ones, and the ones that are there stay in reach. */
const exitNotes = computed(() => map.exitNotes(room));

/** Whatever takes the card away, what was typed goes where it belongs. */
function save(): void {
  keepNote();
  if (!edit.value) return;
  void map.commitPlanField(edit.value, "title");
  void map.commitPlanField(edit.value, "brief");
}
onBeforeUnmount(save);

// ---- exits ------------------------------------------------------------------------

const exits = computed(() => roomExits(map.drawn.value.edges, room));
const places = computed(() =>
  map.drawn.value.nodes.map((other) => other.room).filter((num) => num !== room && num !== 0),
);
const NEW_ROOM = "new";
const form = reactive({ open: false, name: "", to: NEW_ROOM, busy: false });
const exitField = useTemplateRef("exitField");
const moreExits = useTemplateRef("moreExits");
/** The keyboard goes on at the list when the control it was on is gone. */
async function stayAtExits(): Promise<void> {
  await nextTick();
  if (document.activeElement === document.body)
    (moreExits.value?.$el as HTMLElement | undefined)?.focus();
}
function closeForm(): void {
  form.open = false;
  void stayAtExits();
}
async function removeExit({ name, to }: { name: string; to: number }): Promise<void> {
  await map.removePlannedExit(room, name, to);
  await stayAtExits();
}
async function openForm(): Promise<void> {
  const used = new Set(exits.value.map(({ name }) => name.toLowerCase()));
  form.name = ["north", "east", "south", "west"].find((side) => !used.has(side)) ?? "";
  form.to = NEW_ROOM;
  form.open = true;
  await nextTick();
  exitField.value?.select();
}
async function addExit(): Promise<void> {
  const { name, to } = form;
  form.busy = true;
  const added =
    to === NEW_ROOM
      ? await map.addPlannedRoom(room, "New room", "", name)
      : (await map.addPlannedExit(room, name, Number(to))) && Number(to);
  form.busy = false;
  // The form closes over what it added. An exit that was typed meanwhile stays.
  if (added === undefined || added === false || form.name !== name || form.to !== to) return;
  closeForm();
  if (to === NEW_ROOM && map.selected.value === room) emit("go", added);
}

// ---- building ---------------------------------------------------------------------

const building = computed(() => map.buildingRoom.value === room);
const buildReason = computed(() => {
  const other = map.buildingRoom.value;
  if (other !== undefined && !building.value) return `${nameOf(other)} is being built.`;
  return readOnly ? "Editing is paused." : undefined;
});

const card = useTemplateRef("card");
const nameField = useTemplateRef("nameField");
const noteId = useId();
const briefId = useId();
defineExpose({
  save,
  focus: () => card.value?.focus(),
  focusName: () => nameField.value?.select(),
});
</script>

<template>
  <section
    ref="card"
    class="room-card"
    :class="{ 'room-card--play': play }"
    tabindex="-1"
    :aria-label="title"
    :data-room="room"
    data-testid="map-detail"
  >
    <div class="room-card__what">
      <div v-if="!play || title !== numberedSlot('room', room)" class="room-card__head">
        <span>{{ numberedSlot("room", room) }}</span>
        <ActionMenu v-if="!play" label="Room actions" icon-only icon="ellipsis" size="sm">
          <button
            type="button"
            role="menuitem"
            data-testid="map-attach-reference"
            @click="openReferenceUpload(room)"
          >
            Attach reference art
          </button>
          <button
            v-if="!built"
            type="button"
            role="menuitem"
            class="danger"
            data-testid="map-remove-room"
            :disabled="readOnly"
            :title="readOnly ? 'Editing is paused.' : undefined"
            @click="emit('remove')"
          >
            Delete room
          </button>
        </ActionMenu>
      </div>
      <template v-if="play">
        <h3 class="room-card__title">{{ title }}</h3>
        <img
          v-if="thumbs.get(room)"
          class="room-card__picture"
          :src="thumbs.get(room)"
          alt=""
          data-testid="map-picture"
        />
      </template>
      <template v-else>
        <UiInput
          v-if="edit"
          ref="nameField"
          v-model="edit.title.draft"
          size="sm"
          class="room-card__name"
          aria-label="Room name"
          :placeholder="title"
          maxlength="160"
          :readonly="readOnly"
          data-testid="plan-room-title"
          @change="map.commitPlanField(edit, 'title')"
        />
        <p
          v-if="edit && edit.title.conflict !== null"
          class="room-card__clash"
          role="alert"
          data-testid="plan-title-conflict"
        >
          <span>The plan now says “{{ edit.title.conflict }}”.</span>
          <UiButton
            size="sm"
            data-testid="plan-title-keep"
            @click="map.resolvePlanField(edit, 'title', 'mine')"
          >
            Keep mine
          </UiButton>
          <UiButton
            size="sm"
            variant="ghost"
            data-testid="plan-title-use-plan"
            @click="map.resolvePlanField(edit, 'title', 'plan')"
          >
            Use the plan's
          </UiButton>
        </p>
        <div class="room-card__open">
          <template v-if="built">
            <UiButton
              size="sm"
              icon="image"
              data-testid="map-open-picture"
              :disabled="!picture"
              :title="picture ? 'Open PICTURE' : 'This room chooses its PICTURE while you play.'"
              @click="emit('open', 'picture')"
              >PICTURE</UiButton
            >
            <UiButton
              size="sm"
              icon="workflow"
              data-testid="map-open-logic"
              title="Open LOGIC"
              @click="emit('open', 'logic')"
              >LOGIC</UiButton
            >
          </template>
          <template v-else>
            <UiButton
              size="sm"
              variant="primary"
              icon="sparkles"
              data-testid="map-build-room"
              :disabled="map.buildingRoom.value !== undefined || readOnly"
              :title="buildReason"
              @click="map.buildPlannedRoom(room)"
            >
              {{ building ? "Building…" : "Build this room" }}
            </UiButton>
            <UiButton
              v-if="building && !map.buildWaits.value && !engine.state.roomGeneration?.finished"
              class="room-card__stop"
              size="sm"
              data-testid="map-build-stop"
              @click="stopRoomBuild(engine)"
              >Stop</UiButton
            >
          </template>
        </div>
      </template>
    </div>

    <template v-if="!play">
      <div v-if="edit" class="room-card__texts">
        <label class="room-card__label" :for="briefId">What happens here</label>
        <UiInput
          :id="briefId"
          ref="briefField"
          v-model="edit.brief.draft"
          tag="textarea"
          size="sm"
          class="room-card__text"
          rows="3"
          :readonly="readOnly"
          data-testid="plan-room-brief"
          @change="map.commitPlanField(edit, 'brief')"
        />
        <p
          v-if="edit.brief.conflict !== null"
          class="room-card__clash"
          role="alert"
          data-testid="plan-brief-conflict"
        >
          <span>The plan now says “{{ edit.brief.conflict }}”.</span>
          <UiButton
            size="sm"
            data-testid="plan-brief-keep"
            @click="map.resolvePlanField(edit, 'brief', 'mine')"
          >
            Keep mine
          </UiButton>
          <UiButton
            size="sm"
            variant="ghost"
            data-testid="plan-brief-use-plan"
            @click="map.resolvePlanField(edit, 'brief', 'plan')"
          >
            Use the plan's
          </UiButton>
        </p>
      </div>

      <div class="room-card__exits">
        <h4 class="room-card__label">Exits</h4>
        <ul v-if="exits.length">
          <li v-for="exit in exits" :key="`${exit.name}:${exit.to}`" data-testid="map-exit">
            <span class="room-card__way" :title="exit.name">{{ exit.name }}</span>
            <button
              type="button"
              class="room-card__to"
              :title="nameOf(exit.to)"
              @click="emit('go', exit.to)"
            >
              {{ nameOf(exit.to) }}
            </button>
            <small v-if="built && !exit.made">planned</small>
            <UiIconButton
              v-if="exit.planned && !exit.made"
              class="room-card__remove"
              icon="x"
              size="sm"
              :label="`Remove the exit ${exit.name}`"
              :disabled="readOnly"
              :title="readOnly ? 'Editing is paused.' : undefined"
              @click="removeExit(exit)"
            />
          </li>
        </ul>
        <p
          v-if="node.variableExit || node.unknownCalls"
          class="room-card__quiet"
          data-testid="map-runtime-exits"
        >
          Some exits are worked out while you play.<template v-if="node.variableExit">
            They can lead to a missing room.</template
          >
        </p>
        <form
          v-if="form.open"
          class="room-card__add"
          @submit.prevent="addExit"
          @keydown.esc.stop="closeForm"
        >
          <UiInput
            ref="exitField"
            v-model="form.name"
            size="sm"
            maxlength="32"
            aria-label="Exit"
            placeholder="door"
            data-testid="plan-exit-name"
          />
          <UiSelect
            v-model="form.to"
            size="sm"
            block
            aria-label="Leads to"
            data-testid="plan-exit-to"
          >
            <option :value="NEW_ROOM">A new room</option>
            <option v-for="num in places" :key="num" :value="String(num)">{{ nameOf(num) }}</option>
          </UiSelect>
          <div class="room-card__choose">
            <UiButton
              size="sm"
              type="submit"
              data-testid="plan-exit-add"
              :disabled="form.busy || readOnly"
              :title="readOnly ? 'Editing is paused.' : form.busy ? 'Adding…' : undefined"
              >Add</UiButton
            >
            <UiButton size="sm" variant="ghost" @click="closeForm">Cancel</UiButton>
          </div>
        </form>
        <UiButton
          v-else-if="edit"
          ref="moreExits"
          class="room-card__more"
          size="sm"
          variant="ghost"
          icon="plus"
          data-testid="map-add-exit"
          :disabled="readOnly"
          :title="readOnly ? 'Editing is paused.' : undefined"
          @click="openForm"
        >
          Add an exit
        </UiButton>
      </div>
    </template>

    <div class="room-card__note">
      <div class="room-card__notehead">
        <label class="room-card__label" :for="noteId">Playing notes</label>
        <button
          v-if="edit && note.trim()"
          type="button"
          data-testid="map-note-to-room"
          :disabled="readOnly"
          :title="readOnly ? 'Editing is paused.' : undefined"
          @click="addNoteToRoom($event.detail === 0)"
        >
          Add to What happens here
        </button>
      </div>
      <UiInput
        :id="noteId"
        v-model="note"
        tag="textarea"
        size="sm"
        class="room-card__text room-card__text--note"
        rows="1"
        maxlength="4000"
        :placeholder="play ? 'What to remember about this room' : 'Only for you'"
        data-testid="map-note"
        @change="keepNote"
      />
      <label v-for="way in exitNotes" :key="`${way.to}:${way.label}`" class="room-card__waynote">
        <span class="room-card__label">The way to {{ nameOf(way.to) }}</span>
        <UiInput
          :model-value="way.note"
          size="sm"
          maxlength="400"
          data-testid="map-exit-note"
          @change="map.setExitNote(room, way.to, way.label, $event.target.value.trim())"
        />
      </label>
    </div>

    <p
      v-if="!play && map.planError.value"
      class="room-card__error"
      role="alert"
      data-testid="map-plan-error"
    >
      {{ map.planError.value }}
    </p>
  </section>
</template>

<style scoped>
.room-card {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
  min-height: 0;
  box-sizing: border-box;
  padding: var(--space-3) var(--space-4);
  overflow-y: auto;
  color: var(--ink);
  background: var(--surface-1);
  font: var(--text-sm) / var(--leading) var(--font-sans);
}
.room-card:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
.room-card--play {
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
}
.room-card__what,
.room-card__texts,
.room-card__exits,
.room-card__note {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: var(--space-1);
  min-width: 0;
}
.room-card__what {
  gap: var(--space-3);
}
.room-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: calc(var(--space-2) * -1);
}
.room-card:not(.room-card--play) .room-card__head {
  min-height: var(--control-h-sm);
}
.room-card__head > span,
.room-card__label {
  margin: 0;
  color: var(--ink-3);
  font: var(--weight-semibold) var(--text-xs) / var(--leading-tight) var(--font-sans);
}
.room-card__name {
  font-weight: var(--weight-semibold);
}
.room-card__title {
  margin: 0;
  overflow-wrap: anywhere;
  font: var(--weight-semibold) var(--text-lg) / var(--leading-tight) var(--font-sans);
}
.room-card__picture {
  width: 100%;
  aspect-ratio: 1.6;
  border-radius: var(--radius);
  image-rendering: pixelated;
}
.room-card__open {
  display: flex;
  gap: var(--space-3);
}
.room-card__open > * {
  flex: 1;
}
.room-card__open > .room-card__stop {
  flex: none;
}
.room-card__notehead {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}
.room-card__notehead button {
  padding: 0;
  border: 0;
  color: var(--action);
  background: transparent;
  font: var(--weight-medium) var(--text-xs) / var(--leading-tight) var(--font-sans);
  text-align: right;
  cursor: pointer;
}
.room-card__notehead button:hover {
  text-decoration: underline;
}
.room-card__notehead button:disabled {
  color: var(--ink-disabled);
  cursor: not-allowed;
}
/* A text grows with its words. Where the browser cannot do that, it keeps its rows and scrolls. */
@supports (field-sizing: content) {
  .room-card__text.room-card__text {
    field-sizing: content;
    min-block-size: calc(2lh + 2 * var(--space-1) + 2px);
    max-block-size: 12lh;
    resize: none;
  }
}
.room-card__text--note.room-card__text--note {
  min-block-size: var(--control-h-sm);
}
.room-card__waynote {
  display: grid;
  gap: var(--space-1);
  margin-top: var(--space-2);
}
.room-card__exits ul {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}
.room-card__exits li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  min-height: 28px;
}
.room-card__exits small,
.room-card__quiet {
  color: var(--ink-3);
  font-size: var(--text-xs);
}
.room-card__quiet {
  margin: 0;
}
.room-card__way {
  flex: none;
  width: 52px;
  overflow: hidden;
  color: var(--ink-2);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.room-card__to {
  flex: 1;
  min-width: 0;
  padding: var(--space-1) 0;
  overflow: hidden;
  border: 0;
  color: var(--ink);
  background: transparent;
  font: inherit;
  font-weight: var(--weight-semibold);
  text-align: left;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}
.room-card__to:hover {
  color: var(--action);
}
.room-card__remove {
  color: var(--ink-3);
}
.room-card__more {
  justify-self: start;
  margin-left: calc(var(--space-4) * -1);
}
.room-card__add {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: var(--space-2);
}
.room-card__choose {
  display: flex;
  grid-column: 1 / -1;
  gap: var(--space-2);
}
.room-card__clash {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px dashed var(--warn-line);
  border-radius: var(--radius);
  color: var(--warn);
  font-size: var(--text-xs);
  overflow-wrap: anywhere;
}
.room-card__error {
  position: sticky;
  bottom: calc(var(--space-3) * -1);
  margin: 0;
  padding: var(--space-2) 0;
  color: var(--danger);
  background: var(--surface-1);
  font-size: var(--text-xs);
}
@media (pointer: coarse) {
  .room-card__exits li,
  .room-card__notehead button {
    min-height: var(--control-h-touch);
  }
}
</style>
