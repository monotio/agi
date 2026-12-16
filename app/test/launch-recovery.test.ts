import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorldLaunches } from "../../src/authoring/launches.ts";
import { inspectLaunches, repairLaunches } from "../src/studio/workspace/launchRecovery.ts";

test("recovery reports forbidden Launch inputs and repairs them without losing world edits", () => {
  const world = {
    rooms: { "1": { title: "Forest", description: "", exits: {} } },
    facts: { key: "found" },
    quests: {},
    launches: {
      "1": {
        entries: [
          {
            id: "bad",
            name: "Key",
            variables: { "0": 1, "2": 3, "30": 7 },
            flags: { "5": true, "40": true },
          },
        ],
      },
    },
  };
  assert.match(inspectLaunches(world).error, /room transition/);
  const repaired = repairLaunches(world);
  assert.equal(inspectLaunches(repaired).error, "");
  assert.deepEqual(repaired.rooms, world.rooms);
  assert.deepEqual(repaired.facts, world.facts);
  assert.deepEqual(repaired.launches?.["1"]?.entries[0]?.variables, { "30": 7 });
  assert.deepEqual(repaired.launches?.["1"]?.entries[0]?.flags, { "40": true });
  assert.equal(world.launches["1"].entries[0]?.variables["0"], 1);
});

test("repair explicitly removes leading zeros and keeps the room's Launches", () => {
  const world = {
    rooms: {},
    facts: { key: "found" },
    quests: {},
    launches: {
      "02": {
        selected: "key",
        entries: [{ id: "key", name: "Key", flags: { "5": true, "40": true } }],
      },
      "3": { entries: [{ id: "door", name: "Door" }] },
    },
  };
  const original = structuredClone(world);
  const recovery = inspectLaunches(world);
  assert.match(recovery.error, /Invalid launches room '02'/);
  assert.deepEqual(recovery.launches, {});
  assert.equal(recovery.room, 2);
  assert.equal(recovery.repair, "room-keys");
  assert.deepEqual(world, original);
  assert.deepEqual(repairLaunches(world), {
    ...world,
    launches: {
      "2": { selected: "key", entries: [{ id: "key", name: "Key", flags: { "40": true } }] },
      "3": world.launches["3"],
    },
  });
  assert.deepEqual(world, original);
});

test("repair refuses competing room keys and validates every entry before writing", () => {
  const entry = { entries: [{ id: "key", name: "Key" }] };
  const extraField = { id: "bad", name: "Bad", extra: true };
  const cases: [WorldLaunches, RegExp][] = [
    [{ "02": entry, "2": entry }, /competing Launch keys.*2.*02/],
    [{ "002": entry, "02": entry }, /competing Launch keys.*002.*02/],
    [{ "02": entry, "2e0": entry }, /Invalid launches room '2e0'/],
    [{ "02": entry, "3": { entries: [extraField] } }, /Invalid launch field 'extra'/],
  ];
  for (const [launches, error] of cases) {
    const world = { rooms: {}, facts: {}, quests: {}, launches: structuredClone(launches) };
    const original = structuredClone(world);
    assert.throws(() => repairLaunches(world), error);
    assert.deepEqual(world, original);
  }
});
