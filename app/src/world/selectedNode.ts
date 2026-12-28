import { computed, watch, type ComputedRef } from "vue";
import type { RoomGraphNode } from "../../../src/agent/roomMap.ts";
import type { RoomMap } from "./useRoomMap.ts";

/**
 * The room whose card shows. One is always selected, so the card never comes or goes and the map
 * stands still: the one that was picked, else the hero's, else the first.
 */
export function useSelectedNode(
  map: Pick<RoomMap, "drawn" | "selected" | "currentRoom">,
  shown: () => boolean,
): ComputedRef<RoomGraphNode | undefined> {
  const node = computed(() => {
    const { nodes } = map.drawn.value;
    const at = (room: number | null | undefined) => nodes.find((other) => other.room === room);
    return at(map.selected.value) ?? at(map.currentRoom.value) ?? nodes[0];
  });
  watch(
    [shown, () => node.value?.room],
    ([now, room]) => {
      if (now && room !== undefined) map.selected.value = room;
    },
    { immediate: true },
  );
  return node;
}
