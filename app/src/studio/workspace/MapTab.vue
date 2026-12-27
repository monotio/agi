<script setup lang="ts">
/** The map as a tab in Create: the rooms, and the selected room's card beside or below them. */
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import UiButton from "../../ui/UiButton.vue";
import StudioZoom from "../StudioZoom.vue";
import { useEngineApi } from "../../engine/engineContext.ts";
import { useWorkspaceEditor } from "../../shell/workspaceEditor.ts";
import MapRoomCard from "../../world/MapRoomCard.vue";
import WorldGraph from "../../world/WorldGraph.vue";
import { useSelectedNode } from "../../world/selectedNode.ts";
import { useStudioFocus } from "../useStudioFocus.ts";

const { active, rooms, readOnly } = defineProps<{
  active: boolean;
  /** The rooms that the game has, each with the PICTURE it draws. Undefined until they are known. */
  rooms: ReadonlyMap<number, string | undefined> | undefined;
  readOnly: boolean;
}>();
const emit = defineEmits<{ open: [key: string, room: number] }>();
const map = useEngineApi().roomMap;
const editor = useWorkspaceEditor();
const root = useTemplateRef("root");
useStudioFocus(
  root,
  () => "map",
  () => active,
);
const graph = useTemplateRef("graph");
const card = useTemplateRef("card");
const node = useSelectedNode(map, () => active);

watch(
  () => active,
  (shown) => {
    if (!shown) card.value?.save();
    map.showTab(shown);
  },
  { immediate: true },
);
onBeforeUnmount(() => map.showTab(false));

const isBuilt = (room: number) => rooms?.has(room) ?? true;

/** A double click opens the PICTURE. A room that draws none has its LOGIC, as in the parts list. */
function openRoom(room: number, kind?: "picture" | "logic"): void {
  if (!rooms?.has(room)) return;
  const picture = rooms.get(room);
  emit("open", kind !== "logic" && picture ? picture : `logic:${room}`, room);
}
/** Follow an exit: the reader goes along to the next card. */
async function go(room: number): Promise<void> {
  map.selected.value = room;
  await nextTick();
  card.value?.focus();
}

/** The next card takes the keyboard over from the one that is gone. */
async function removeRoom(room: number): Promise<void> {
  if (!(await map.removePlannedRoom(room))) return;
  await nextTick();
  if (document.activeElement === document.body) card.value?.focus();
}

const adding = ref(false);
async function addRoom(): Promise<void> {
  const before = map.selected.value;
  adding.value = true;
  const room = await map.addPlannedRoom(null, "New room", "", "");
  adding.value = false;
  // Somebody who went on to another room meanwhile stays there.
  if (room === undefined || !active || map.selected.value !== before) return;
  map.selected.value = room;
  await nextTick();
  card.value?.focusName();
}

const planned = computed(
  () => map.drawn.value.nodes.filter((other) => other.planned && !isBuilt(other.room)).length,
);
const plural = (count: number) => `${count} ${count === 1 ? "room" : "rooms"}`;
onBeforeUnmount(
  editor.registerStatusMeta("map", () => {
    const all = plural(map.drawn.value.nodes.length);
    return planned.value ? `${all}, ${planned.value} planned` : all;
  }),
);
onBeforeUnmount(
  editor.registerFrameActions("map", () => [
    {
      id: "map-tidy",
      label: "Tidy the rooms",
      testId: "map-reset-layout",
      title: "Put every room in its own place again.",
      run: () => map.resetLayout(),
    },
  ]),
);
onBeforeUnmount(
  editor.registerKeySheet("map", () => ({
    name: "World map",
    sections: [
      {
        title: "The selected room",
        rows: [
          { keys: ["Enter"], does: "Show its card" },
          { keys: ["Arrows"], does: "Move the room" },
          { keys: ["Shift+Arrows"], does: "Move it further" },
        ],
      },
      {
        title: "View",
        rows: [
          { keys: ["+"], does: "Zoom in" },
          { keys: ["-"], does: "Zoom out" },
          { keys: ["0"], does: "Zoom to fit" },
          { keys: ["?"], does: "This list" },
        ],
      },
    ],
  })),
);
function onKeydown(ev: KeyboardEvent): void {
  if (ev.key !== "?" || (ev.target as Element).closest("input, textarea, select")) return;
  ev.preventDefault();
  ev.stopPropagation();
  editor.keysOpen.value = true;
}
</script>

<template>
  <div
    ref="root"
    class="map-tab"
    role="group"
    aria-label="World map"
    tabindex="-1"
    data-testid="map-tab"
    :data-analysis="map.analysisStatus.value"
    @keydown="onKeydown"
  >
    <div class="map-tab__body">
      <WorldGraph ref="graph" :built="rooms" @open="openRoom">
        <UiButton
          class="map-tab__add"
          size="sm"
          icon="plus"
          data-testid="map-add-room"
          :disabled="adding || readOnly || !map.canPlan.value"
          :title="readOnly ? 'Editing is paused.' : adding ? 'Adding…' : undefined"
          @click="addRoom"
        >
          Add a room
        </UiButton>
      </WorldGraph>
      <MapRoomCard
        v-if="node"
        ref="card"
        :key="node.room"
        :node
        :built="isBuilt(node.room)"
        :picture="!!rooms?.get(node.room)"
        :read-only="readOnly"
        @open="openRoom(node.room, $event)"
        @go="go"
        @remove="removeRoom(node.room)"
      />
    </div>
    <Teleport :disabled="!active" defer to="#workspace-status-left">
      <div v-show="active" class="map-tab__status">
        <span class="map-tab__hint">Drag moves a room. Double-click opens its PICTURE.</span>
        <StudioZoom
          v-if="graph"
          :zoom="graph.zoom"
          :fitted="graph.fitted"
          @zoom="graph.zoomBy($event)"
        />
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.map-tab {
  flex: 1;
  min-width: 0;
  min-height: 0;
  container-type: size;
  outline: none;
}
.map-tab__body {
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  grid-template-columns: minmax(0, 1fr) 264px;
  height: 100%;
}
.map-tab__body > :deep(.room-card) {
  border-left: 1px solid var(--hairline);
}
.map-tab__add {
  background: var(--surface-overlay);
}
.map-tab__status {
  display: flex;
  flex: 1;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  min-width: 0;
  container-type: inline-size;
  font-family: var(--font-sans);
}
.map-tab__hint {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Beside the Agent the map keeps the width, and the card stands below it in three columns. */
@container (max-width: 760px) {
  .map-tab__body {
    grid-template-rows: minmax(0, 1fr) minmax(0, 204px);
    grid-template-columns: minmax(0, 1fr);
  }
  .map-tab__body > :deep(.room-card) {
    display: grid;
    grid-template-rows: auto 1fr;
    grid-template-columns: 200px minmax(0, 1.2fr) minmax(0, 1fr);
    gap: var(--space-3) var(--space-5);
    border-top: 1px solid var(--hairline);
    border-left: 0;
  }
  .map-tab__body > :deep(.room-card) > .room-card__what {
    grid-area: 1 / 1 / 3;
  }
  .map-tab__body > :deep(.room-card) > .room-card__texts {
    grid-area: 1 / 2;
  }
  .map-tab__body > :deep(.room-card) > .room-card__note {
    grid-area: 2 / 2;
  }
  .map-tab__body > :deep(.room-card) > .room-card__exits {
    grid-area: 1 / 3 / 3;
  }
  .map-tab__body > :deep(.room-card) > .room-card__error {
    grid-column: 1 / -1;
  }
}
/* Beside the Agent on a small laptop the exits keep a column of their own. */
@container (max-width: 640px) {
  .map-tab__body > :deep(.room-card) {
    grid-template-rows: auto auto 1fr;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  }
  .map-tab__body > :deep(.room-card) > .room-card__what {
    grid-area: 1 / 1;
  }
  .map-tab__body > :deep(.room-card) > .room-card__texts {
    grid-area: 2 / 1;
  }
  .map-tab__body > :deep(.room-card) > .room-card__note {
    grid-area: 3 / 1;
  }
  .map-tab__body > :deep(.room-card) > .room-card__exits {
    grid-area: 1 / 2 / 4;
  }
}
/* Too narrow for columns: one below the other. */
@container (max-width: 480px) {
  .map-tab__body {
    grid-template-rows: minmax(0, 1fr) minmax(0, 1.05fr);
  }
  .map-tab__body > :deep(.room-card) {
    display: flex;
    gap: var(--space-3);
  }
}
/* The status bar has no room for the whole sentence. */
@container (max-width: 440px) {
  .map-tab__hint {
    display: none;
  }
}
@media (max-width: 600px) {
  .map-tab__status {
    justify-content: flex-end;
  }
}
</style>
