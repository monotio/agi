import { test } from "node:test";
import assert from "node:assert/strict";
import { itemRoomOptions, movesObjects } from "../src/studio/workspace/itemRoomOptions.ts";
import { buildObjectFile } from "../../src/authoring/inventory.ts";
import { DEFAULT_V2_PROFILE } from "../../src/runtime/profile.ts";

test("object locations keep special meanings and numeric room order with shared names", () => {
  assert.deepEqual(
    itemRoomOptions({
      rooms: [
        { room: 8, title: "Garden" },
        { room: 3 },
        { room: 1, title: "Meadow" },
        { room: 255, title: "Reserved" },
        { room: 0, title: "Reserved" },
      ],
    }),
    [
      { num: 255, label: "Carried by the player" },
      { num: 0, label: "Nowhere" },
      { num: 1, label: "Meadow · Room 1" },
      { num: 3, label: "Room 3" },
      { num: 8, label: "Garden · Room 8" },
    ],
  );
});

test("only an object the game already has can move", () => {
  const objects = (...rooms: number[]) =>
    rooms.map((startingRoom, at) => ({ name: `thing ${at}`, startingRoom }));
  const moves = (before: number[], after: number[]) => {
    const text = JSON.stringify(objects(...after));
    const answers = [JSON.stringify(objects(...before)), buildObjectFile(objects(...before))].map(
      (old) => movesObjects(DEFAULT_V2_PROFILE, old, text),
    );
    assert.equal(answers[0], answers[1], "an imported game answers the same");
    return answers[0];
  };
  assert.equal(moves([0, 3], [0, 8]), true);
  assert.equal(moves([0, 3], [0, 3, 8]), false, "a new object starts in its room at once");
  assert.equal(moves([0, 3], [0]), false);
  assert.equal(movesObjects(DEFAULT_V2_PROFILE, "[]", undefined), false, "other parts changed");
});
