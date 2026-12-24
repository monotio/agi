import { readInventoryObjects } from "../../../../src/authoring/inventory.ts";
import type { AgiProfile } from "../../../../src/runtime/profile.ts";
import { numberedLabel, type NumberedLabelContext } from "../../../../src/logic/numberedLabels.ts";

export function itemRoomOptions(context: NumberedLabelContext): { num: number; label: string }[] {
  return [
    { num: 255, label: "Carried by the player" },
    { num: 0, label: "Nowhere" },
    ...(context.rooms ?? [])
      .filter(({ room }) => room >= 1 && room <= 254)
      .sort((a, b) => a.room - b.room)
      .map(({ room }) => ({ num: room, label: numberedLabel("room", room, context, "row") })),
  ];
}

/** Whether objects a game already has start in another room. A running game keeps their places. */
export function movesObjects(
  profile: AgiProfile,
  before: string | Uint8Array | null | undefined,
  after: string | Uint8Array | null | undefined,
): boolean {
  if (!before || !after) return false;
  const rooms = (content: string | Uint8Array) =>
    (typeof content === "string"
      ? (JSON.parse(content) as { startingRoom?: number }[])
      : readInventoryObjects(content, profile)
    ).map((item) => item.startingRoom ?? 0);
  const old = rooms(before);
  return rooms(after).some((room, index) => index < old.length && room !== old[index]);
}
