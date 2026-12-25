export type RoomActionKind = "place-ego" | "response" | "door" | "add-item" | "play-sound";
export const ROOM_ACTION_LABELS: Record<RoomActionKind, string> = {
  "place-ego": "Place hero",
  response: "Answer a sentence",
  door: "Door",
  "add-item": "Thing to pick up",
  "play-sound": "Sound when…",
};
