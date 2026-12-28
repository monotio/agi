import assert from "node:assert/strict";
import { test } from "node:test";
import { createAuthoringState } from "../src/agent/authoringState.ts";
import {
  addExit,
  addRoom,
  describeRoom,
  removeExit,
  removeRoom,
  renameRoom,
  worldDocument,
  type WorldPlan,
} from "../src/agent/worldPlan.ts";

const NONE: ReadonlySet<number> = new Set();

function planWith(
  rooms: Record<string, { title: string; description?: string; exits?: Record<string, number> }>,
): WorldPlan {
  const { world } = createAuthoringState();
  for (const [room, { title, description = "", exits = {} }] of Object.entries(rooms))
    world.rooms[room] = { title, description, exits };
  return world;
}

test("a new room takes the lowest number that the plan and the game leave free", () => {
  const plan = planWith({ 1: { title: "Hall" }, 3: { title: "Vault" } });
  assert.equal(addRoom(plan, { title: " Attic ", description: " Dust. " }, new Set([2, 4])), 5);
  assert.deepEqual(plan.rooms["5"], { title: "Attic", description: "Dust.", exits: {} });
  assert.equal(addRoom(plan, { title: "Cellar", description: "" }, NONE), 2);
  assert.throws(() => addRoom(plan, { title: "  ", description: "" }, NONE), /needs a name/);
});

test("a full plan refuses one more room, until one is removed", () => {
  const plan = planWith(
    Object.fromEntries(
      Array.from({ length: 255 }, (_, index) => [index + 1, { title: `R${index + 1}` }]),
    ),
  );
  const add = () => addRoom(plan, { title: "One more", description: "" }, NONE);
  assert.throws(add, /No free room numbers remain/);
  removeRoom(plan, 255);
  assert.equal(add(), 255);
});

test("a name and what happens there are trimmed, and a room outside the plan is refused", () => {
  const plan = planWith({ 1: { title: "Hall" } });
  renameRoom(plan, 1, " Parlor ");
  describeRoom(plan, 1, " A marble parlor. ");
  assert.deepEqual(plan.rooms["1"], {
    title: "Parlor",
    description: "A marble parlor.",
    exits: {},
  });
  assert.throws(() => renameRoom(plan, 1, "   "), /needs a name/);
  assert.throws(() => renameRoom(plan, 9, "Nope"), /Room 9 is not in the plan/);
  assert.throws(() => describeRoom(plan, 9, "x"), /Room 9 is not in the plan/);
});

test("naming a generated Room N makes that exact text an explicit title", () => {
  const plan = planWith({ 2: { title: "Room 2" } });
  plan.rooms["2"]!.titleIsDefault = true;
  renameRoom(plan, 2, "Room 2");
  assert.equal(plan.rooms["2"]!.titleIsDefault, undefined);
});

test("an exit joins two rooms of the plan and never takes the place of another exit", () => {
  const plan = planWith({
    1: { title: "Hall" },
    2: { title: "Vault" },
    3: { title: "Cellar" },
  });
  addExit(plan, 1, " east ", 2);
  assert.deepEqual(plan.rooms["1"]!.exits, { east: 2 });
  addExit(plan, 1, "east", 2);
  assert.throws(() => addExit(plan, 1, "east", 3), /leads to room 2 already/);
  assert.throws(() => addExit(plan, 1, "nowhere", 9), /Room 9 is not in the plan/);
  assert.throws(() => addExit(plan, 9, "east", 2), /Room 9 is not in the plan/);
  assert.throws(() => addExit(plan, 1, "  ", 2), /needs a name/);
  assert.deepEqual(plan.rooms["1"]!.exits, { east: 2 });
  assert.throws(() => removeExit(plan, 1, "east", 3), /leads to room 2 now/);
  removeExit(plan, 1, "east", 2);
  assert.deepEqual(plan.rooms["1"]!.exits, {});
});

test("a removed room takes the exits and the launches that need it along", () => {
  const plan = planWith({
    1: { title: "Hall", exits: { east: 2, down: 3 } },
    2: { title: "Vault", exits: { west: 1 } },
    3: { title: "Cellar" },
  });
  plan.launches = {
    2: { entries: [{ id: "l2", name: "In Vault" }] },
    1: { entries: [{ id: "l1", name: "From Vault", cameFrom: { room: 2, edge: 4 } }] },
  };
  removeRoom(plan, 2);
  assert.equal(plan.rooms["2"], undefined);
  assert.deepEqual(plan.rooms["1"]!.exits, { down: 3 });
  assert.equal(plan.launches?.["2"], undefined);
  assert.equal(plan.launches?.["1"]?.entries[0]?.cameFrom, undefined);
  assert.throws(() => removeRoom(plan, 2), /Room 2 is not in the plan/);
});

test("the stored plan keeps the limits that update_plan has", () => {
  const plan = planWith({ 1: { title: "Hall" } });
  assert.deepEqual(JSON.parse(worldDocument(plan)), plan);
  plan.rooms["1"]!.title = "x".repeat(200);
  assert.throws(() => worldDocument(plan), /title|long|character/i);
  plan.rooms["1"] = { title: "Hall", description: "", exits: { east: 999 } };
  assert.throws(() => worldDocument(plan));
});
