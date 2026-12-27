import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAuthoringState,
  validateAuthoringState,
  resourceCacheHint,
} from "../src/agent/authoringState.ts";

test("project authoring state validates and detaches named bindings and world facts", () => {
  const state = createAuthoringState();
  state.bindings["door_open"] = { kind: "flag", num: 40 };
  state.world.rooms["1"] = { title: "Hall", description: "A quiet hall.", exits: { east: 2 } };
  state.world.facts["caretaker"] = "Keeps the brass key.";
  state.world.quests["enter_garden"] = {
    description: "Open the garden gate.",
    requires: [],
    completedFlag: "door_open",
  };
  const restored = validateAuthoringState(JSON.parse(JSON.stringify(state)));
  assert.deepEqual(restored, state);
  restored.bindings["door_open"]!.num = 41;
  assert.equal(state.bindings["door_open"]!.num, 40);
  assert.throws(() => validateAuthoringState({ ...state, version: 9 }), /version/);
  assert.throws(
    () => validateAuthoringState({ ...state, bindings: { bad: { kind: "flag", num: 256 } } }),
    /binding/,
  );
  assert.throws(
    () =>
      validateAuthoringState({
        ...state,
        world: {
          ...state.world,
          rooms: { "1": { title: "Bad", description: "", exits: { east: -1 } } },
        },
      }),
    /exit/,
  );
});

test("resource revisions distinguish absent, empty, and byte changes", () => {
  assert.equal(resourceCacheHint(null), "absent");
  assert.equal(resourceCacheHint(new Uint8Array()), "0-811c9dc5");
  assert.notEqual(
    resourceCacheHint(new Uint8Array([1, 2])),
    resourceCacheHint(new Uint8Array([2, 1])),
  );
  assert.equal(
    resourceCacheHint(new Uint8Array([1, 2])),
    resourceCacheHint(new Uint8Array([1, 2])),
  );
});

test("naming evidence reads current and legacy roles without rewriting saved values", () => {
  for (const role of ["Changed", "Read", "Used", "Set", "Checked"]) {
    const state = createAuthoringState();
    state.bindings["door_open"] = {
      kind: "flag",
      num: 40,
      evidence: [{ logic: 1, line: 1, role, text: "set(f40);", nearbyMessages: [] }],
    };
    assert.deepEqual(validateAuthoringState(JSON.parse(JSON.stringify(state))), state);
  }
});

test("a World that was saved without its facts and quests still opens", () => {
  const rooms = { "1": { title: "Cave", description: "Dark.", exits: {} } };
  const { world } = validateAuthoringState({ version: 1, bindings: {}, world: { rooms } });
  assert.deepEqual(world, { rooms, facts: {}, quests: {} });
});

test("a game that came without a plan opens again after you add a Launch", () => {
  const launches = { "1": { entries: [{ id: "launch-1", name: "With the key" }] } };
  const { world } = validateAuthoringState({ version: 1, bindings: {}, world: { launches } });
  assert.deepEqual(world, { rooms: {}, facts: {}, quests: {}, launches });
  const damaged = { version: 1, bindings: {}, world: { rooms: null } };
  assert.throws(() => validateAuthoringState(damaged), /Invalid rooms/);
});
