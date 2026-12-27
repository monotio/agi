<script setup lang="ts">
/**
 * The map in Play: a window over the paused game with the rooms the player has found, the ways
 * walked between them, and Playing notes. In Create the map is a tab (studio/workspace/MapTab.vue).
 */
import { ref, useTemplateRef, watch } from "vue";
import UiDialog from "../ui/UiDialog.vue";
import StudioZoom from "../studio/StudioZoom.vue";
import { useEngineApi } from "../engine/engineContext.ts";
import MapRoomCard from "./MapRoomCard.vue";
import WorldGraph from "./WorldGraph.vue";
import { useSelectedNode } from "./selectedNode.ts";

const map = useEngineApi().roomMap;
const graph = useTemplateRef("graph");
/** App mounts the window while the map is open. */
const shown = ref(true);
watch(shown, (value) => {
  if (!value) map.closeMap();
});
// The map opens where the hero stands.
map.selected.value = map.currentRoom.value ?? undefined;
const node = useSelectedNode(map, () => shown.value);
</script>

<template>
  <UiDialog
    v-model:open="shown"
    title="World map"
    size="lg"
    flush
    class="world-map"
    close-testid="map-close"
    data-testid="world-map"
    :data-analysis="map.analysisStatus.value"
  >
    <div class="world-map__body">
      <WorldGraph ref="graph">
        <StudioZoom
          v-if="graph"
          :zoom="graph.zoom"
          :fitted="graph.fitted"
          @zoom="graph.zoomBy($event)"
        />
      </WorldGraph>
      <MapRoomCard v-if="node" :key="node.room" :node play />
    </div>
  </UiDialog>
</template>

<style scoped>
.world-map.ui-dialog {
  width: min(1040px, 94vw);
  height: 86dvh;
  max-height: 86dvh;
}
.world-map :deep(.ui-dialog__body) {
  display: flex;
  flex-direction: column;
}
.world-map__body {
  display: grid;
  flex: 1;
  grid-template-rows: minmax(0, 1fr);
  grid-template-columns: minmax(0, 1fr) 280px;
  min-height: 0;
  border-top: 1px solid var(--hairline);
}
.world-map__body > :deep(.room-card) {
  border-left: 1px solid var(--hairline);
}
@media (max-width: 700px) {
  .world-map__body {
    grid-template-rows: minmax(0, 1fr) auto;
    grid-template-columns: minmax(0, 1fr);
  }
  .world-map__body > :deep(.room-card) {
    max-height: 45dvh;
    border-top: 1px solid var(--hairline);
    border-left: 0;
  }
}
</style>
