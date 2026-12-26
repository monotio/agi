import assert from "node:assert/strict";
import { test } from "node:test";
import * as fc from "fast-check";
import { createOrders, type Step } from "./workspaceOrders.ts";

const page = fc.constantFrom<0 | 1>(0, 0, 0, 1);
const wait = fc.constantFrom(0, 0, 5, 30, 120, 300, 900, 3000);
const part = fc.constantFrom("logic:1", "logic:1", "logic:2", "notes");
const place = fc.constantFrom("top", "bottom");
const step = (weight: number, fields: Record<string, fc.Arbitrary<unknown>>) => ({
  weight,
  arbitrary: fc.record({ page, wait, ...fields }) as unknown as fc.Arbitrary<Step>,
});
const does = (...names: Step["do"][]) => ({ do: fc.constantFrom(...names) });
const steps = fc.array(
  fc.oneof(
    step(10, { ...does("type"), part, place }),
    step(3, { ...does("rename"), room: fc.constantFrom(1, 2) }),
    step(2, does("launch")),
    step(6, { ...does("update"), restart: fc.boolean() }),
    step(6, does("undo", "undo", "redo")),
    step(4, { ...does("agent"), part, place }),
    step(2, { ...does("choose"), keep: fc.constantFrom("edit", "game") }),
    step(1, does("discard")),
    step(3, does("switch", "takeBack")),
    step(2, {
      ...does("refuse"),
      kind: fc.constantFrom("database", "values", "both"),
      ms: fc.constantFrom(100, 1000, 5000),
    }),
    step(3, { ...does("leave"), how: fc.constantFrom("close", "crash") }),
    step(2, does("rest")),
  ),
  { minLength: 3, maxLength: 24 },
);

/** Orders that once lost something, kept as they were found. */
const FOUND: { readonly rule: string; readonly plan: readonly Step[] }[] = [
  {
    rule: "a line typed while an Update saves stays in the draft",
    plan: [
      { page: 0, do: "type", part: "logic:1", place: "bottom", wait: 5 },
      { page: 0, do: "update", restart: true, wait: 120 },
      { page: 0, do: "type", part: "logic:1", place: "top", wait: 0 },
    ],
  },
  {
    rule: "a room name entered while an Update saves stays in the draft",
    plan: [
      { page: 0, do: "type", part: "logic:1", place: "bottom", wait: 0 },
      { page: 0, do: "update", restart: false, wait: 0 },
      { page: 0, do: "rename", room: 1, wait: 120 },
    ],
  },
  {
    rule: "a line typed as a game opens does not take the place of an unsaved one",
    plan: [
      { page: 0, do: "type", part: "logic:1", place: "top", wait: 3000 },
      { page: 0, do: "leave", how: "close", wait: 120 },
      { page: 0, do: "undo", wait: 60 },
      { page: 0, do: "type", part: "logic:1", place: "bottom", wait: 3000 },
    ],
  },
  {
    rule: "a line typed just before a Discard that storage refuses is saved after all",
    plan: [
      { page: 0, do: "type", part: "notes", place: "top", wait: 30 },
      { page: 0, do: "refuse", kind: "both", ms: 5000, wait: 30 },
      { page: 0, do: "discard", wait: 120 },
    ],
  },
  {
    rule: "lines typed while Undo takes a Launch back stay in the draft",
    plan: [
      { page: 0, do: "launch", wait: 0 },
      { page: 0, do: "type", part: "logic:1", place: "top", wait: 300 },
      { page: 0, do: "undo", wait: 0 },
      { page: 0, do: "type", part: "logic:1", place: "top", wait: 0 },
      { page: 0, do: "type", part: "logic:1", place: "top", wait: 0 },
    ],
  },
  {
    rule: "an Agent change made while the next game loads is saved before the game closes",
    plan: [
      { page: 0, do: "type", part: "notes", place: "top", wait: 0 },
      { page: 0, do: "switch", wait: 0 },
      { page: 0, do: "agent", part: "logic:1", place: "top", wait: 5 },
      { page: 0, do: "refuse", kind: "values", ms: 100, wait: 900 },
    ],
  },
  {
    rule: "an Update keeps what the Agent put in the same LOGIC while the Update got ready",
    plan: [
      { page: 0, do: "type", part: "logic:1", place: "bottom", wait: 3000 },
      { page: 0, do: "update", restart: true, wait: 20 },
      { page: 0, do: "agent", part: "logic:1", place: "top", wait: 0 },
    ],
  },
];
const SEEDS = [1, 2, 3, 4];
const orders = await createOrders();

for (const { rule, plan } of FOUND)
  test(rule, async () => {
    // Storage answers after a random moment, so each order meets it at ten different ones.
    for (let clock = 1; clock <= 10; clock++)
      assert.deepEqual((await orders.run(plan, clock)).failures, []);
  });

/**
 * Seeds are fixed so that a change is judged by the same orders every time. To look for new
 * ones, give ORDERS_MINUTES and an ORDERS_SEED. Setting only ORDERS_SEED and FC_PATH as the
 * failure prints them runs one order again.
 */
test("nothing a person made is lost without a notice, in any order of actions", async () => {
  const minutes = Number(process.env["ORDERS_MINUTES"] ?? 0);
  const own = process.env["ORDERS_SEED"];
  let ran = 0;
  let saved = 0;
  for (const seed of own === undefined ? SEEDS : [Number(own)])
    await fc.assert(
      fc.asyncProperty(steps, fc.integer({ min: 1, max: 2 ** 31 }), async (plan, clock) => {
        const { failures, claims } = await orders.run(plan, clock);
        ran++;
        saved += claims;
        assert.deepEqual(failures, []);
      }),
      {
        seed,
        numRuns: minutes ? 1_000_000 : 12,
        ...(minutes ? { interruptAfterTimeLimit: minutes * 60_000 } : {}),
        path: process.env["FC_PATH"] ?? "",
      },
    );
  if (minutes) console.log(`${ran} orders, ${saved} times Saved was read back from storage`);
  if (own === undefined) assert.ok(saved > ran, "every order reads Saved back from storage");
});
